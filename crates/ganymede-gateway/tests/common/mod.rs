//! Shared by the tests that run a server in this process.

/// A `JUPYTER_DATA_DIR` of this test binary's own, so file ids and run
/// records don't go to the developer's.
pub fn temp_data_dir() -> std::path::PathBuf {
    static DATA_DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
    DATA_DIR
        .get_or_init(|| {
            // Kept, not deleted on drop: in use while this binary runs.
            let dir = tempfile::tempdir().expect("a temp data dir").keep();
            std::env::set_var("JUPYTER_DATA_DIR", &dir);
            dir
        })
        .clone()
}
