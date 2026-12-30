import Foundation

/// What was open on the iPad or iPhone (#1225), kept for the whole app:
/// iPadOS drops a scene's storage when the app is swiped away, and the
/// iPhone's scene keeps nothing. Not a setting, and not synced. The rules
/// compile on the Mac too, for the tests; only the iPad and iPhone use them.
struct LastOpen {
    static let tabsKey = "lastOpen.ipadTabs"
    static let notebookKey = "lastOpen.phoneNotebook"

    /// The iPhone's open notebook.
    struct Notebook: Codable, Equatable {
        /// The machine it is on; nil for this device.
        var machine: String? = nil
        /// Its path on that place's server.
        var path: String
    }

    let defaults: UserDefaults

    /// The last used iPad window's tabs, as `IPadRestorableTabSet.encoded()`.
    var tabs: String {
        get { defaults.string(forKey: Self.tabsKey) ?? "" }
        nonmutating set { defaults.set(newValue, forKey: Self.tabsKey) }
    }

    /// The iPhone's notebook; nil when the folder list was showing.
    var notebook: Notebook? {
        get {
            defaults.data(forKey: Self.notebookKey)
                .flatMap { try? JSONDecoder().decode(Notebook.self, from: $0) }
        }
        nonmutating set {
            if let newValue, let data = try? JSONEncoder().encode(newValue) {
                defaults.set(data, forKey: Self.notebookKey)
            } else {
                defaults.removeObject(forKey: Self.notebookKey)
            }
        }
    }
}

// MARK: - iPad

extension IPadRestorableTabSet {
    /// The set without what a page reports as it loads (titles, language,
    /// view) and without who saved it when: what is left changes only when
    /// the tabs do.
    var withoutPageDetails: IPadRestorableTabSet {
        IPadRestorableTabSet(
            tabs: tabs.map { tab in
                if case .page(let target, _, _, _, _) = tab {
                    return .page(target: target, title: nil, language: nil, machineName: nil)
                }
                return tab
            },
            selectedIndex: selectedIndex
        )
    }
}

/// How one iPad scene starts: which saved tabs it takes, and whether its own
/// may still arrive. `@SceneStorage` can be empty at `onAppear` and fill in
/// some hundred milliseconds later. It can also be old: iPadOS writes it out
/// only now and then, so after the app ends abruptly it may hold less than the
/// app's own copy (#1563). Each saved value therefore names its scene and
/// counts its saves (`stamped`), and the newer of one scene's two wins.
struct IPadSceneStart {
    /// This process's claim on the last used window's tabs. The first
    /// notebook scene to start takes it. The claim stays held while iPadOS
    /// still has the session of any notebook scene that has started. When
    /// the person has closed all of them, the next new window takes the tabs
    /// again.
    struct Claim: Equatable {
        var taken = false
        /// The session ids of the notebook scenes that have started.
        var scenes: Set<String> = []

        /// `open` are the session ids of `UIApplication.openSessions`, which
        /// include scenes disconnected to save memory and leave out windows
        /// the person closed. Before any scene has said its id, a taken
        /// claim is held.
        func isHeld(open: Set<String>) -> Bool {
            taken && (scenes.isEmpty || !scenes.isDisjoint(with: open))
        }
    }

    @MainActor static var claim = Claim()

    /// The app's copy as this launch found it, which the first `begin` takes,
    /// before any scene writes: a scene starting first replaces the live copy,
    /// which may be the only newest tabs of another (#1563).
    @MainActor static var launchCopy: String?

    /// Names this scene in what it saves: the one its saved tabs name, else a
    /// new one.
    private(set) var sceneID = UUID().uuidString

    /// How many times the scene's tabs have been saved. A count and not a
    /// date, so a changed clock doesn't matter.
    private(set) var revision = 0

    /// Whether `started` has run: before that, a saved value isn't another
    /// name to take up.
    private var hasStarted = false

    /// Whether the scene has saved tabs still to come, as found at `begin`.
    private var awaitsSaved = false

    /// Whether the scene left the screen before those arrived.
    private var leftWaiting = false

    /// Whether this scene has held more than start tabs.
    private(set) var used = false

    /// What the scene showed when it had no saved tabs of its own; nil once
    /// its tabs are its own to save.
    private(set) var untouched: IPadRestorableTabSet?

    /// Whether the scene's saved tabs may still arrive, and so mustn't be
    /// written over.
    var isProvisional: Bool { untouched != nil }

    /// Takes up the scene's saved value `own`, and the app's copy, live
    /// (`last`) and as launched with (`launch`): the scene goes on under
    /// `own`'s name, and counts on from the highest of those that are its own.
    mutating func identify(own: String, last: String, launch: String = "") {
        let own = IPadRestorableTabSet(saved: own)
        if let scene = own?.scene { sceneID = scene }
        revision = own?.revision ?? 0
        for value in [last, launch] {
            guard let copy = IPadRestorableTabSet(saved: value), copy.scene == sceneID
            else { continue }
            revision = max(revision, copy.revision ?? 0)
        }
    }

    /// The scene's saved value `own`, or the app's copy `last` when the same
    /// scene saved it later: `own` wasn't written out before the app ended.
    static func fresher(own: String, last: String) -> String {
        guard let mine = IPadRestorableTabSet(saved: own),
              let copy = IPadRestorableTabSet(saved: last),
              let scene = mine.scene, copy.scene == scene,
              let count = mine.revision, let later = copy.revision, later > count
        else { return own }
        return last
    }

    /// The freshest of the scene's saved value and the two copies.
    private static func freshest(own: String, last: String, launch: String) -> String {
        fresher(own: fresher(own: own, last: launch), last: last)
    }

    /// `snapshot` as the scene saves it, one save further on when it
    /// `changed`. What holds no tabs is returned as it is.
    mutating func stamped(_ snapshot: String, changed: Bool) -> String {
        guard var set = IPadRestorableTabSet(saved: snapshot) else { return snapshot }
        if changed { revision += 1 }
        set.scene = sceneID
        set.revision = revision
        return set.encoded()
    }

    /// The tabs a scene restores at its first appear: its own, or a newer
    /// copy of them from the app, else the app's last ones, when no other
    /// notebook scene holds the claim.
    static func tabs(
        own: String, last: String, launch: String = "", claim: inout Claim, open: Set<String>
    ) -> String? {
        let held = claim.isHeld(open: open)
        // The scenes it was held by are gone: this one's claim is new.
        if !held { claim.scenes = [] }
        claim.taken = true
        if !own.isEmpty { return freshest(own: own, last: last, launch: launch) }
        return held || last.isEmpty ? nil : last
    }

    /// The app-wide copy to write for a scene showing `snapshot`, or nil to
    /// leave it: only the scene in front writes it (`active`), and a scene
    /// that has only ever shown start tabs never does, so a blank window
    /// doesn't erase the kept tabs. One whose tabs were all closed writes
    /// that there are none. A provisional scene doesn't either: its saved
    /// value, which may still arrive, is compared with the copy, so the copy
    /// keeps its name and count. Such a scene shows only what the copy holds,
    /// or start tabs.
    mutating func appCopy(of snapshot: String, active: Bool) -> String? {
        if !Self.holdsNothing(snapshot) { used = true }
        return active && used && !isProvisional ? snapshot : nil
    }

    private static func holdsNothing(_ snapshot: String) -> Bool {
        guard let set = IPadRestorableTabSet(saved: snapshot) else { return true }
        return set.tabs.allSatisfy { tab in
            if case .page(let target, _, _, _, _) = tab { return target.isBlankThisDevice }
            return false
        }
    }

    /// The scene had no saved tabs, and shows `snapshot`.
    mutating func awaitSaved(showing snapshot: String) {
        untouched = Self.shape(snapshot)
    }

    /// The scene's tabs changed to `snapshot`. Returns whether to save it:
    /// not while only page details differ from what a provisional scene
    /// started with. A real change makes the tabs the scene's own.
    mutating func shouldSave(_ snapshot: String) -> Bool {
        guard let untouched else { return true }
        guard Self.shape(snapshot) != untouched else { return false }
        self.untouched = nil
        return true
    }

    // MARK: What the scene does, and what it then writes

    /// The values to write to the scene's storage and to the app's copy; nil
    /// leaves that one as it is.
    struct Writes: Equatable {
        var own: String?
        var app: String?
    }

    /// The scene's first appear. Returns the saved tabs to show, if any; not
    /// with `takesSaved` false, at a launch that opens something else. Show
    /// them, then call `started`. The first scene to begin fills `launchCopy`
    /// from `last`.
    mutating func begin(
        own: String, last: String, takesSaved: Bool, claim: inout Claim,
        launchCopy: inout String?, open: Set<String>
    ) -> String? {
        let launch = launchCopy ?? last
        launchCopy = launch
        identify(own: own, last: last, launch: launch)
        guard takesSaved else { return nil }
        awaitsSaved = own.isEmpty
        return Self.tabs(own: own, last: last, launch: launch, claim: &claim, open: open)
    }

    /// The scene shows its first tabs, `snapshot`. Nothing is written over
    /// saved tabs that haven't arrived yet.
    mutating func started(showing snapshot: String, active: Bool) -> Writes {
        hasStarted = true
        guard awaitsSaved else { return save(snapshot, active: active) }
        awaitSaved(showing: snapshot)
        // Writes nothing, but notes that the scene holds tabs.
        return Writes(app: appCopy(of: snapshot, active: active))
    }

    /// The tabs changed to `snapshot`.
    mutating func changed(to snapshot: String, active: Bool) -> Writes {
        shouldSave(snapshot) ? save(snapshot, active: active) : Writes()
    }

    /// The scene became active: the window used last wins.
    mutating func activated(showing snapshot: String) -> Writes {
        guard appCopy(of: snapshot, active: true) != nil else { return Writes() }
        return Writes(app: stamped(snapshot, changed: false))
    }

    /// The scene is leaving the screen: it saves what it still holds back.
    mutating func left(showing snapshot: String) -> Writes {
        settle() ? save(snapshot, active: false) : Writes()
    }

    /// The scene's saved value changed to `saved` (see `arrived`). `show`
    /// shows the tabs it is given and returns what is then shown, which is
    /// saved even when it is no different. A copy under a name the scene
    /// gives up here is written under the new one, active or not.
    mutating func arrive(
        _ saved: String, last: String, launch: String, showing snapshot: String, used: Bool,
        active: Bool, show: (String) -> String
    ) -> Writes {
        let name = sceneID
        var writes: Writes
        switch arrived(saved, last: last, launch: launch, showing: snapshot, used: used) {
        case .ignore: return Writes()
        case .keepShown: writes = save(snapshot, active: active)
        case .restore(let chosen): writes = save(show(chosen), active: active)
        }
        if sceneID != name, IPadRestorableTabSet(saved: last)?.scene == name {
            writes.app = writes.own
        }
        return writes
    }

    /// One value, for both places.
    private mutating func save(_ snapshot: String, active: Bool) -> Writes {
        let value = stamped(snapshot, changed: true)
        return Writes(own: value, app: appCopy(of: snapshot, active: active) == nil ? nil : value)
    }

    // MARK: Saved tabs

    /// What to do with saved tabs that arrive late.
    enum Arrival: Equatable {
        case ignore
        /// Show these saved tabs.
        case restore(String)
        /// Keep what the scene shows, and save it as the scene's own.
        case keepShown
    }

    /// The scene's saved value changed from outside, to `saved`, while it
    /// shows `snapshot` and the app's copy is `last`, `launch` at launch. A
    /// provisional scene whose tabs nobody has changed takes it, or a newer
    /// copy of it, but not when `used`: restoring would discard a page the
    /// person used or has unsaved edits in. Tabs it already shows aren't
    /// loaded again.
    ///
    /// A scene whose tabs are already its own keeps them. A value under
    /// another name is then the one it saved under before this launch: it
    /// takes up that name, so that the value, if it is what the next launch
    /// reads, loses to what is shown. Its own writes come here too, under its
    /// own name. (A value that never arrives before the app ends can't be
    /// told from another scene's.)
    ///
    /// Except one that left the screen while still waiting, and has shown only
    /// start tabs that nobody used: it takes the value as above, rather than
    /// save a start tab over it.
    mutating func arrived(
        _ saved: String, last: String, launch: String = "", showing snapshot: String, used: Bool
    ) -> Arrival {
        guard let value = IPadRestorableTabSet(saved: saved) else { return .ignore }
        if let untouched, Self.shape(snapshot) == untouched {
            self.untouched = nil
            identify(own: saved, last: last, launch: launch)
        } else {
            guard hasStarted, value.scene != sceneID else { return .ignore }
            let missed = leftWaiting && !self.used && Self.holdsNothing(snapshot)
            // Without a name, there is none to take up.
            guard missed || value.scene != nil else { return .ignore }
            untouched = nil
            leftWaiting = false
            let count = revision
            identify(own: saved, last: last, launch: launch)
            revision = max(revision, count)
            guard missed else { return .keepShown }
        }
        let chosen = Self.freshest(own: saved, last: last, launch: launch)
        return used || Self.shape(chosen) == Self.shape(snapshot) ? .keepShown : .restore(chosen)
    }

    /// The scene is leaving the screen: what was saved of it has arrived by
    /// now or won't. Returns whether it was provisional, and so has its tabs
    /// still to save.
    mutating func settle() -> Bool {
        defer { untouched = nil }
        if isProvisional { leftWaiting = true }
        return isProvisional
    }

    private static func shape(_ snapshot: String) -> IPadRestorableTabSet? {
        IPadRestorableTabSet(saved: snapshot)?.withoutPageDetails
    }
}

// MARK: - iPhone

/// What an iPhone launch opens.
enum PhoneReopen: Equatable {
    /// The folder list, with nothing kept.
    case list
    /// Something else was asked for at launch: it wins. The record goes, so
    /// a request that opens nothing leaves the list the next time; one that
    /// opens a notebook records it.
    case dropped
    case thisDevice(path: String)
    case machine(Remote, path: String)

    /// Whether the launch forgets the record.
    var clearsRecord: Bool { self == .list || self == .dropped }

    /// `fileExists` says whether this device's file at a server path is
    /// there, in a folder still in the app. A machine's notebook is not
    /// looked for: its page waits for the machine.
    static func decide(
        _ record: LastOpen.Notebook?, askedElsewhere: Bool = false,
        remotes: [Remote], fileExists: (String) -> Bool
    ) -> PhoneReopen {
        if askedElsewhere { return .dropped }
        guard let record, !record.path.isEmpty else { return .list }
        guard let machine = record.machine else {
            return fileExists(record.path) ? .thisDevice(path: record.path) : .list
        }
        guard let remote = remotes.first(where: {
            $0.hasMachine && $0.id.uuidString.caseInsensitiveCompare(machine) == .orderedSame
        }) else { return .list }
        return .machine(remote, path: record.path)
    }
}

/// What of the iPhone's screen the record follows.
struct PhoneShown: Equatable {
    /// Whether the notebook screen is in the stack, with or without a
    /// reference over it.
    var notebook: Bool
    /// The scene's machine; nil for this device.
    var machine: String?
    /// The page's open file.
    var path: String?
    /// The notebook the page was last asked to open (`PageModel.askedOpen`).
    var asked: String?
    /// Whether the page is connected.
    var ready: Bool
}

/// What a change of `PhoneShown` does to the record.
enum PhoneRecordChange: Equatable {
    case keep
    case clear
    case write(LastOpen.Notebook)

    /// A notebook is recorded as it is asked for, so one whose page is still
    /// loading, or waiting for its machine, is the one reopened. A page that
    /// then reports another replaces it. A page with no path keeps the
    /// record, unless it had a file open and, still connected, now has none.
    static func between(_ old: PhoneShown, _ new: PhoneShown) -> PhoneRecordChange {
        guard old != new else { return .keep }
        guard new.notebook else { return .clear }
        let reported = new.path.flatMap { $0.isEmpty ? nil : $0 }
        let asked = new.asked.flatMap { $0.isEmpty ? nil : $0 }
        func write(_ path: String) -> PhoneRecordChange {
            .write(LastOpen.Notebook(machine: new.machine, path: path))
        }
        if old.asked != new.asked, let asked { return write(asked) }
        if old.path != new.path, let reported { return write(reported) }
        // Back on the notebook screen.
        if !old.notebook || old.machine != new.machine, let path = reported ?? asked {
            return write(path)
        }
        return old.path != nil && reported == nil && new.ready ? .clear : .keep
    }
}

#if os(iOS)
import SwiftUI
import UIKit

/// Keeps `sessionID` as the session of the iPad scene the view is in (#1225).
/// A modifier of its own, so that ContentView's long chain has no branch more
/// for the type checker.
struct SceneSessionTracking: ViewModifier {
    let isEnabled: Bool
    @Binding var sessionID: String?

    func body(content: Content) -> some View {
        content.background {
            if isEnabled {
                SceneSessionReader { sessionID = $0 }
            }
        }
    }
}

/// Says which scene session a view is in, once it is in a window.
struct SceneSessionReader: UIViewRepresentable {
    var onSession: @MainActor (String) -> Void

    func makeUIView(context: Context) -> Reader {
        let view = Reader()
        view.onSession = onSession
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: Reader, context: Context) {
        view.onSession = onSession
    }

    final class Reader: UIView {
        var onSession: (@MainActor (String) -> Void)?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard let id = window?.windowScene?.session.persistentIdentifier else { return }
            // Later, as a view may be updating now.
            DispatchQueue.main.async { [weak self] in self?.onSession?(id) }
        }
    }
}
#endif
