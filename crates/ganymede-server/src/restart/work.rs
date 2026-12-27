//! The runs under way that a restart in place must not cut short: cells a
//! room has queued, `notebooks.run`, `POST /api/notebooks/run` and MCP's.
//! [`KernelManager::busy`](ganymede_api::KernelManager::busy) sees the
//! kernels, which are idle between two cells.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard};

#[derive(Default)]
struct Gate {
    holds: usize,
    next: u64,
    /// Each run's kernel, once it has one.
    runs: BTreeMap<u64, Option<String>>,
}

impl Gate {
    /// `None` for nothing under way, else the kernels of the runs that have
    /// one.
    #[cfg_attr(not(all(unix, feature = "subprocess")), allow(dead_code))]
    fn under_way(&self) -> Option<Vec<String>> {
        (!self.runs.is_empty()).then(|| self.runs.values().flatten().cloned().collect())
    }
}

#[derive(Clone, Default)]
pub(crate) struct Work(Arc<Mutex<Gate>>);

fn lock(gate: &Mutex<Gate>) -> MutexGuard<'_, Gate> {
    gate.lock().unwrap_or_else(|e| e.into_inner())
}

impl Work {
    /// A run on `kernel`, under way until the returned value is dropped.
    /// `None` while held: a restart was accepted. While one is being
    /// decided ([`Self::hold_if`]), this waits for the answer.
    pub(crate) fn begin(&self, kernel: Option<&str>) -> Option<Running> {
        let mut gate = lock(&self.0);
        if gate.holds > 0 {
            return None;
        }
        let id = gate.next;
        gate.next += 1;
        gate.runs.insert(id, kernel.map(str::to_string));
        Some(Running {
            gate: self.0.clone(),
            id,
        })
    }

    /// Ask `decide` whether to let no run begin until the returned
    /// [`Hold`] is dropped, giving it what is under way ([`Gate::under_way`]).
    /// Runs are held only if it says `Ok`, so an `Err` fails none: a
    /// [`Self::begin`] meanwhile waits for the answer. `decide` runs under
    /// this lock, so it must not call into `Work` (it would deadlock) or
    /// drop a [`Running`] or a [`Hold`].
    #[cfg_attr(not(all(unix, feature = "subprocess")), allow(dead_code))]
    pub(crate) fn hold_if<T, E>(
        &self,
        decide: impl FnOnce(Option<Vec<String>>) -> Result<T, E>,
    ) -> Result<(Hold, T), E> {
        let mut gate = lock(&self.0);
        let decided = decide(gate.under_way())?;
        gate.holds += 1;
        Ok((Hold(self.0.clone()), decided))
    }

    /// A hold, whatever is under way.
    #[cfg(test)]
    pub(crate) fn hold(&self) -> Hold {
        match self.hold_if(|_| Ok::<_, std::convert::Infallible>(())) {
            Ok((hold, ())) => hold,
            Err(never) => match never {},
        }
    }

    /// What is under way, as [`Self::hold_if`] gives it.
    #[cfg(test)]
    pub(crate) fn under_way(&self) -> Option<Vec<String>> {
        lock(&self.0).under_way()
    }
}

/// One run under way.
pub(crate) struct Running {
    gate: Arc<Mutex<Gate>>,
    id: u64,
}

impl Running {
    /// The kernel the run has started.
    pub(crate) fn set_kernel(&mut self, kernel: &str) {
        lock(&self.gate)
            .runs
            .insert(self.id, Some(kernel.to_string()));
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        lock(&self.gate).runs.remove(&self.id);
    }
}

/// While one is held, no run begins.
#[must_use = "runs are held only until this is dropped"]
pub(crate) struct Hold(Arc<Mutex<Gate>>);

impl Drop for Hold {
    fn drop(&mut self) {
        lock(&self.0).holds -= 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    /// A run that begins while a restart is being decided gets the answer:
    /// let in after a refusal, refused after an accept.
    #[test]
    fn a_run_that_begins_during_the_decision_gets_its_answer() {
        for accept in [false, true] {
            let work = Work::default();
            let (deciding, asked) = mpsc::channel();
            let (answer, answered) = mpsc::channel();
            let let_in = std::thread::scope(|scope| {
                let other = work.clone();
                let run = scope.spawn(move || {
                    asked.recv().unwrap();
                    let let_in = other.begin(None).is_some();
                    let _ = answer.send(let_in);
                    let_in
                });
                let held = work.hold_if(|_| {
                    deciding.send(()).unwrap();
                    // `begin` waits for this to return, so nothing comes.
                    // The wait gives one that doesn't time to answer early.
                    let _ = answered.recv_timeout(Duration::from_millis(500));
                    accept.then_some(()).ok_or(())
                });
                assert_eq!(held.is_ok(), accept);
                // While `held` lives.
                run.join().unwrap()
            });
            assert_eq!(let_in, !accept);
        }
    }

    #[test]
    fn a_decision_that_panics_holds_nothing() {
        let work = Work::default();
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = work.hold_if(|_| -> Result<(), ()> { panic!("no answer") });
        }));
        assert!(panicked.is_err());
        assert!(work.begin(None).is_some());
    }
}
