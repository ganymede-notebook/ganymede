#if os(macOS)
import AppKit
import SwiftUI
import XCTest

/// The inspector at a set interface text size (#1451): the real view in an
/// offscreen window at its narrowest, the folded strip and the wrapping row.
@MainActor
final class InspectorInterfaceSizeTests: XCTestCase {
    private var saved = CodeFontSetting()

    override func setUp() async throws {
        saved = CodeFont.setting
        setSizes(interface: nil)
    }

    override func tearDown() async throws {
        CodeFont.setting = saved
    }

    /// The fields, rows and tab picker follow a change while showing.
    func testVariablesFollowAChangeWhileShowing() throws {
        let window = try open(.variables, state: focused())
        defer { window.close() }
        let caption = InterfaceFonts().points(.caption)
        XCTAssertTrue(pump(window) { fieldSizes(in: window).count == 2 && rowsHeight(in: window) > 0 })
        XCTAssertEqual(fieldSizes(in: window), [caption, caption])
        XCTAssertEqual(picker(in: window)?.controlSize, .regular)
        let height = rowsHeight(in: window)

        setSizes(interface: CodeFont.maxSize)
        let large = InterfaceFonts(size: CodeFont.maxSize).points(.caption)
        XCTAssertTrue(
            pump(window) {
                fieldSizes(in: window).allSatisfy { abs($0 - large) < 0.5 }
                    && rowsHeight(in: window) > height * 1.5
                    && picker(in: window)?.controlSize == .large
            },
            "kept the standard size: fields \(fieldSizes(in: window)), rows \(rowsHeight(in: window)) of \(height)"
        )

        setSizes(interface: nil)
        XCTAssertTrue(
            pump(window) {
                fieldSizes(in: window) == [caption, caption] && abs(rowsHeight(in: window) - height) < 1
            },
            "kept the large size: fields \(fieldSizes(in: window)), rows \(rowsHeight(in: window)) of \(height)"
        )
    }

    /// Every text and symbol of Variables is larger at the largest size, so
    /// none keeps a fixed font: by its accessibility label or text, with room
    /// for each on one line.
    func testEveryPartGrows() throws {
        let menus = ["Sort variables", "Sort departures", "100/pg"]
        let tree = ["Expand all variables", "Collapse all variables"]
        let focusedParts = [
            "Restore Layout",
            // The breadcrumbs, the sort menu and the fallback banner.
            "Globals", "flights", "departures", "Open departures in modal", "Sort departures",
            "Filtering/sorting current page only (50 of 5,000,000)",
            // The footer pager and its page-size menu.
            "51–100 of 5,000,000 (9,000,000 total)", "100/pg",
            "Previous page of departures", "1/50,000", "Next page of departures",
        ]
        let globalsParts = [
            "Sort variables", "Show functions", "Run",
            // The result drawer.
            "RESULT", "Open flights.size in modal", "Pin flights.size", "Dismiss result", "result",
            // The pinned watches: the header, one that failed, one loading.
            "Pinned", "aLongExpression.thatKeeps.going", "Unpin aLongExpression.thatKeeps.going",
            "It failed for a reason.", "Try another.",
            "another.longExpression.stillLoading", "Unpin another.longExpression.stillLoading",
            // A row and a row pager.
            "Expand key", "key", "Map(5,000,000)",
            "1–50 of 5,000,000", "Previous page of a", "1/100,000", "Next page of a",
        ]
        // A watch that worked and an expression that failed.
        let results = try state([
            "rows": rows,
            "evalResult": ["kind": "error", "expression": "x", "message": "x is not defined", "hint": "Run it."],
            "pinned": [["id": "p1", "expression": "total", "rows": [row("total", extra: ["value": "3 entries"])]]],
        ])
        let resultsParts = ["3 entries", "Unpin total", "ERROR", "x is not defined", "Run it."]
        let cases = [
            (try focused(), focusedParts + tree), (try globals(), globalsParts + tree), (results, resultsParts),
        ]
        for (state, parts) in cases {
            let standard = try partSizes(parts, menus: menus, state: state, size: nil)
            let large = try partSizes(parts, menus: menus, state: state, size: CodeFont.maxSize)
            for (shown, size) in [(standard, "no"), (large, "the largest")] {
                let missing = parts.filter { shown[$0] == nil }
                XCTAssertEqual(missing, [], "missing at \(size) size, of \(shown.keys.sorted())")
            }
            for part in parts {
                guard let before = standard[part], let after = large[part] else { continue }
                XCTAssertGreaterThan(before, 0, part)
                // A menu's width has its arrow too.
                XCTAssertGreaterThan(after, before * (menus.contains(part) ? 1.3 : 1.5), "\(part) kept its size")
            }
        }
    }

    /// The list gives its rows its own font, so what it shows for no
    /// variables sets the size itself.
    func testTheListsEmptyRowsTakeTheSize() throws {
        let pinned = [["id": "p1", "expression": "a", "loading": true]]
        let query: [String: Any] = [
            "rootFilter": "", "rootSort": "natural", "hideFunctions": true, "collectionFilter": "",
            "collectionSortBy": "index", "collectionSortDir": "asc",
        ]
        for hidden in [0, 3] {
            let empty = try state([
                "rows": [Any](), "pinned": pinned,
                "query": query.merging(["hiddenFunctionCount": hidden]) { _, new in new },
            ])
            let height = { (size: Double?) throws -> CGFloat in
                self.setSizes(interface: size)
                let window = try self.open(.variables, state: empty)
                defer { window.close() }
                XCTAssertTrue(self.pump(window) { self.rowsHeight(in: window) > 0 })
                _ = self.pump(window, seconds: 0.3) { false }
                let table = try XCTUnwrap(self.descendants(NSTableView.self, of: window.contentView).first)
                return table.rect(ofRow: table.numberOfRows - 1).height
            }
            let standard = try height(nil)
            XCTAssertGreaterThan(try height(CodeFont.maxSize), standard * 1.4, "\(hidden) hidden")
        }
    }

    /// At the largest size nothing the inspector draws with AppKit reaches
    /// past its narrowest width, focused on a collection or at Globals.
    func testLargestSizeStaysInsideTheNarrowestInspector() throws {
        setSizes(interface: CodeFont.maxSize)
        let width = InspectorController.minWidth
        for state in [try focused(), try globals()] {
            let window = try open(.variables, state: state)
            defer { window.close() }
            XCTAssertTrue(pump(window) { rowsHeight(in: window) > 0 })
            _ = pump(window, seconds: 0.3) { false }
            // A scroll view's content may be wider than it (the
            // breadcrumbs scroll sideways), so the walk stops at each, and
            // the list's rows are added.
            let views = outside(window.contentView) + descendants(NSTableRowView.self, of: window.contentView)
            let frames = views.map { $0.convert($0.bounds, to: nil) }
            XCTAssertGreaterThanOrEqual(frames.map(\.minX).min() ?? -1, -0.5)
            XCTAssertLessThanOrEqual(frames.map(\.maxX).max() ?? .infinity, width + 0.5)
            XCTAssertEqual(window.frame.width, width, accuracy: 0.5, "content widened the window")
        }
    }

    /// The Agent tab has its own size: the interface's changes neither its
    /// prompt's font nor its transcript's height.
    func testTheAgentTabKeepsItsOwnSize() throws {
        let standard = try agentMeasures()
        XCTAssertGreaterThan(standard.prompt, 0, "no prompt field")
        XCTAssertGreaterThan(standard.transcript, 0)
        setSizes(interface: CodeFont.maxSize)
        let large = try agentMeasures()
        XCTAssertEqual(large.prompt, standard.prompt)
        XCTAssertEqual(large.transcript, standard.transcript, accuracy: 1)
    }

    /// The column of icons grows while it shows; the row over or under the
    /// panel doesn't.
    func testTheFoldedColumnFollowsAndTheRowDoesNot() {
        let items = [FoldedStrip.Item(title: "Variables", systemImage: "list.bullet", action: {})]
        let column = NSHostingView(rootView: FoldedStrip(items: items, axis: .vertical).fixedSize())
        let row = NSHostingView(rootView: FoldedStrip(items: items, axis: .horizontal).fixedSize())
        let windows = [show(column), show(row)]
        defer { windows.forEach { $0.close() } }
        // A view hears of a change only once it has appeared.
        windows.forEach { _ = pump($0, seconds: 0.3) { false } }
        XCTAssertEqual(column.fittingSize.width, FoldedStrip.thickness, accuracy: 0.5)
        let rowSize = row.fittingSize

        setSizes(interface: CodeFont.maxSize)
        let large = InterfaceFonts(size: CodeFont.maxSize).length(FoldedStrip.thickness)
        XCTAssertTrue(
            pump(windows[0]) { abs(column.fittingSize.width - large) < 0.5 },
            "kept the standard width: \(column.fittingSize.width)"
        )
        _ = pump(windows[1], seconds: 0.3) { false }
        XCTAssertEqual(row.fittingSize.width, rowSize.width, accuracy: 0.5)
        XCTAssertEqual(row.fittingSize.height, rowSize.height, accuracy: 0.5)

        setSizes(interface: nil)
        XCTAssertTrue(
            pump(windows[0]) { abs(column.fittingSize.width - FoldedStrip.thickness) < 0.5 },
            "kept the large width: \(column.fittingSize.width)"
        )
    }

    /// A deep row at the largest size in a narrow row: the name follows the
    /// chevron on its line, after as much indent as leaves it room.
    func testADeepRowKeepsItsChevronAndRoomForItsName() throws {
        final class Frames { var all: [String: CGRect] = [:] }
        let frames = Frames()
        let fonts = InterfaceFonts(size: CodeFont.maxSize)
        let width = CGFloat(InspectorController.minWidth) - 40
        let deep = try variableRow(row("aVariableWithAVeryLongNameIndeed", depth: 6))
        let root = VariableRow(row: deep, toggle: {}, focus: {})
            .environment(\.interfaceFonts, fonts)
            .frame(width: width)
            .overlayPreferenceValue(VariableRowParts.self) { parts in
                GeometryReader { proxy in
                    Color.clear.onAppear { frames.all = parts.mapValues { proxy[$0] } }
                }
            }
        let window = show(NSHostingView(rootView: root))
        defer { window.close() }
        XCTAssertTrue(pump(window) { frames.all.count == 2 })
        let chevron = try XCTUnwrap(frames.all["chevron"])
        let name = try XCTUnwrap(frames.all["name"])
        let indent = min(6 * fonts.depthIndent, width - fonts.length(50))
        XCTAssertGreaterThan(indent, 0)
        XCTAssertEqual(chevron.minX, indent, accuracy: 1)
        XCTAssertGreaterThanOrEqual(name.minX, chevron.maxX)
        XCTAssertEqual(name.midY, chevron.midY, accuracy: 2, "the chevron left the name's line")
        XCTAssertGreaterThanOrEqual(name.width, 60)
        XCTAssertLessThanOrEqual(name.maxX, width + 0.5)
    }

    /// At a set size the hover buttons lie over the row: it is as high under
    /// the pointer as not, with them or without.
    func testHoverButtonsDoNotChangeARowsHeight() throws {
        final class Frames { var buttons = false }
        let fonts = InterfaceFonts(size: CodeFont.maxSize)
        let entry = try variableRow(row("key", extra: ["badge": "Map(5,000,000)"]))
        let height = { (buttons: Bool, hovered: Bool) -> CGFloat in
            let shown = Frames()
            let view = VariableRow(
                row: entry, allowFocus: buttons, toggle: {}, focus: {},
                onExpand: buttons ? {} : nil, hovered: hovered
            )
            .environment(\.interfaceFonts, fonts)
            .frame(width: CGFloat(InspectorController.minWidth) - 40)
            .overlayPreferenceValue(VariableRowParts.self) { parts in
                Color.clear.onAppear { shown.buttons = parts["buttons"] != nil }
            }
            let host = NSHostingView(rootView: view)
            let window = self.show(host)
            defer { window.close() }
            _ = self.pump(window, seconds: 0.3) { false }
            XCTAssertEqual(shown.buttons, buttons && hovered)
            return host.fittingSize.height
        }
        let plain = height(false, false)
        XCTAssertGreaterThan(plain, 0)
        XCTAssertEqual(height(true, false), plain, accuracy: 0.5)
        XCTAssertEqual(height(true, true), plain, accuracy: 0.5)
        XCTAssertEqual(height(false, true), plain, accuracy: 0.5)
    }

    /// Unset, the footer pager is one line, whatever height it is offered.
    func testTheUnsetFooterPagerIsOneLine() throws {
        final class Frames { var pager = CGRect.zero }
        let frames = Frames()
        let pager = try XCTUnwrap(focused().variables?.focusPager)
        let root = VStack(spacing: 0) {
            VariablesFooterPager(pager: pager, label: "departures", disabled: false) { _, _ in }
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { frames.pager = $0 }
            Color.clear
        }
        .frame(width: 280, height: 400)
        let window = show(NSHostingView(rootView: root))
        defer { window.close() }
        XCTAssertTrue(pump(window) { frames.pager.height > 0 })
        XCTAssertLessThan(frames.pager.height, 45)
    }

    /// A change of size while the filter has the keyboard leaves it there.
    func testTheFilterKeepsFocusThroughAChangeOfSize() throws {
        let window = try open(.variables, state: focused())
        defer { window.close() }
        XCTAssertTrue(pump(window) { fieldSizes(in: window).count == 2 })
        let field = try XCTUnwrap(
            descendants(NSTextField.self, of: window.contentView).first {
                ($0.placeholderString ?? $0.placeholderAttributedString?.string ?? "").hasPrefix("Filter")
            }
        )
        XCTAssertTrue(window.makeFirstResponder(field))
        let editor = try XCTUnwrap(field.currentEditor())

        for size in [CodeFont.maxSize, nil] {
            setSizes(interface: size)
            let points = InterfaceFonts(size: size).points(.caption)
            XCTAssertTrue(pump(window) { fieldSizes(in: window).allSatisfy { abs($0 - points) < 0.5 } })
            XCTAssertTrue(window.firstResponder === editor, "the filter lost the keyboard at \(size ?? 0)")
            XCTAssertTrue(field.window === window, "the filter was remade")
        }
    }

    /// What doesn't fit a row starts the next, and a view that fills takes
    /// what its row has left.
    func testTheWrappingRow() {
        final class Frames { var all: [Int: CGRect] = [:] }
        let frames = Frames()
        let probe = { (id: Int, width: CGFloat) in
            Color.clear
                .frame(width: width, height: 10)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .named("row")) } action: { frames.all[id] = $0 }
        }
        let wrap = InterfaceWrapLayout(spacing: 5)
        let root = wrap {
            Color.clear
                .frame(height: 10)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .named("row")) } action: { frames.all[0] = $0 }
                .interfaceFills(minimum: 30)
            probe(1, 40)
            probe(2, 70)
            probe(3, 20)
        }
        .coordinateSpace(.named("row"))
        .frame(width: 100)
        let host = NSHostingView(rootView: root)
        XCTAssertEqual(host.fittingSize.height, 24, accuracy: 0.5, "two rows of 10 and the gap")
        host.frame = NSRect(x: 0, y: 0, width: 100, height: 24)
        let window = NSWindow(contentRect: host.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.close() }
        XCTAssertTrue(pump(window) { frames.all.count == 4 })
        XCTAssertEqual(frames.all[0]?.width ?? 0, 55, accuracy: 0.5)
        XCTAssertEqual(frames.all[1]?.minX ?? 0, 60, accuracy: 0.5)
        XCTAssertEqual(frames.all[2]?.minX ?? -1, 0, accuracy: 0.5)
        XCTAssertEqual(frames.all[2]?.minY ?? 0, 14, accuracy: 0.5)
        XCTAssertEqual(frames.all[3]?.minX ?? 0, 75, accuracy: 0.5)
    }

    func testIndentsStopGrowing() {
        XCTAssertEqual(InterfaceFonts().depthIndent, 12)
        XCTAssertEqual(InterfaceFonts(size: 32).depthIndent, InterfaceFonts(size: 18).length(12))
        XCTAssertEqual(InterfaceFonts().controlSize(.mini), .mini)
        XCTAssertEqual(InterfaceFonts(size: 32).controlSize(.regular), .large)
    }

    // MARK: Fixtures

    private func row(_ name: String, depth: Int = 0, extra: [String: Any] = [:]) -> [String: Any] {
        [
            "name": name, "type": "Map", "value": String(repeating: "value ", count: 20),
            "path": [name], "depth": depth, "expandable": true, "expanded": depth == 0,
        ].merging(extra) { _, new in new }
    }

    private func state(_ variables: [String: Any]) throws -> PageState {
        let body: [String: Any] = [
            "path": "Io.ipynb", "dirty": false, "status": "idle", "kernel": "cdp",
            "kernelDisplayName": "TypeScript", "kernelMissing": false, "trusted": true,
            "cellType": "code", "kernels": [Any](), "backend": NSNull(),
            "variables": [
                "state": "ready", "message": NSNull(),
                "capabilities": ["paging": true, "filter": true, "sort": true, "pureEvaluate": true],
            ].merging(variables) { _, new in new },
        ]
        return try XCTUnwrap(PageState(body: body))
    }

    private var rows: [[String: Any]] {
        [
            row("aVariableWithAVeryLongNameIndeed", extra: ["badge": "Map(5,000,000)"]),
            row("key", depth: 3, extra: ["entryKind": "map-entry"]),
            [
                "name": "pager", "type": "object", "value": "", "path": ["a"], "depth": 4,
                "expandable": false, "expanded": false, "rowKind": "pager",
                "pager": ["path": ["a"], "start": 0, "count": 50, "total": 5_000_000, "pageSize": 50],
            ],
        ]
    }

    private func focused() throws -> PageState {
        try state([
            "rows": rows,
            "focusPath": ["flights", "departures"],
            "focusPager": [
                "path": ["flights"], "start": 50, "count": 50, "total": 5_000_000, "pageSize": 100,
                "unfilteredTotal": 9_000_000,
            ],
            "query": [
                "rootFilter": "", "rootSort": "name-asc", "hideFunctions": true, "collectionFilter": "",
                "collectionSortBy": "value", "collectionSortDir": "desc", "collectionClientFallback": true,
            ],
        ])
    }

    private func globals() throws -> PageState {
        try state([
            "rows": rows,
            "evalResult": ["kind": "result", "expression": "flights.size", "rows": [row("result")]],
            "pinned": [
                [
                    "id": "p1", "expression": "aLongExpression.thatKeeps.going",
                    "error": "It failed for a reason.", "hint": "Try another.",
                ],
                ["id": "p2", "expression": "another.longExpression.stillLoading", "loading": true],
            ],
        ])
    }

    private func variableRow(_ values: [String: Any]) throws -> PageState.Variables.Row {
        try XCTUnwrap(state(["rows": [values]]).variables?.rows.first)
    }

    // MARK: Hosting

    private func show(_ host: NSView) -> NSWindow {
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(contentRect: host.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderFront(nil)
        return window
    }

    private func setSizes(interface: Double?) {
        var setting = CodeFont.setting
        setting.interfaceSize = interface
        CodeFont.setting = setting
    }

    private func open(
        _ tab: InspectorTab, state: PageState, agent: AgentSnapshot? = nil, fills: Bool = false
    ) throws -> NSWindow {
        let page = PageModel()
        page.update(state)
        if let agent { page.updateAgent(agent) }
        let width = fills ? 1200 : InspectorController.minWidth
        let available = width + InspectorController.notebookRoom
        let inspector = InspectorController()
        inspector.show(tab)
        inspector.resize(to: width, available: available)
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: width, height: 800),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(
            rootView: Inspector(inspector: inspector, page: page, available: available, fills: fills)
        )
        window.setContentSize(NSSize(width: width, height: 800))
        window.orderFront(nil)
        return window
    }

    private func agentMeasures() throws -> (prompt: CGFloat, transcript: CGFloat) {
        let messages = (0..<12).map { index in
            AgentMessage(
                id: "m\(index)", role: index % 2 == 0 ? "user" : "assistant",
                text: "Load the data, clean the columns and plot the totals by month.",
                streaming: false, toolCalls: nil, timestamp: Double(index)
            )
        }
        var state = PageState()
        state.path = "Io.ipynb"
        let window = try open(
            .agent, state: state,
            agent: AgentSnapshot(enabled: true, messages: messages, modelLabel: "Test")
        )
        defer { window.close() }
        XCTAssertTrue(pump(window) { !fieldSizes(in: window).isEmpty })
        _ = pump(window, seconds: 0.5) { false }
        let transcript = descendants(NSScrollView.self, of: window.contentView)
            .max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
        return (
            CGFloat(fieldSizes(in: window).first ?? 0),
            transcript?.documentView?.frame.height ?? 0
        )
    }

    /// The drawn height of each of `parts` the wide inspector shows. A menu's
    /// height is its control's, but its width follows its label.
    private func partSizes(
        _ parts: [String], menus: [String], state: PageState, size: Double?
    ) throws -> [String: CGFloat] {
        setSizes(interface: size)
        let window = try open(.variables, state: state, fills: true)
        defer { window.close() }
        // SwiftUI makes most accessibility elements only for a client.
        let setValue = NSSelectorFromString("accessibilitySetValue:forAttribute:")
        defer { NSApplication.shared.perform(setValue, with: false, with: "AXEnhancedUserInterface") }
        NSApplication.shared.perform(setValue, with: true, with: "AXEnhancedUserInterface")
        var frames: [String: CGRect] = [:]
        _ = pump(window) {
            // The list's cells are hosts of their own.
            for host in descendants(NSView.self, of: window.contentView)
            where String(describing: Swift.type(of: host)).contains("HostingView") {
                addFrames(of: host, to: &frames)
            }
            return parts.allSatisfy { frames[$0] != nil }
        }
        let minimums = ["Show functions", "Expand all variables", "Collapse all variables"]
        return frames.reduce(into: [:]) { sizes, part in
            if menus.contains(part.key) {
                sizes[part.key] = part.value.width
            } else if minimums.contains(part.key) {
                // These buttons have a least size, which grows without their font.
                sizes[part.key] = inkHeight(part.value, in: window)
            } else {
                sizes[part.key] = part.value.height
            }
        }
    }

    /// Adds the screen frames of `element` and what it holds, by label, text or title.
    private func addFrames(of element: NSObject, to frames: inout [String: CGRect]) {
        func value(_ key: String) -> Any? {
            element.responds(to: NSSelectorFromString(key)) ? element.value(forKey: key) : nil
        }
        // A menu has only a title, an attributed one.
        let title = value("accessibilityTitle")
        let names = [
            value("accessibilityLabel") as? String, value("accessibilityValue") as? String,
            title as? String ?? (title as? NSAttributedString)?.string,
        ]
        let name = names.compactMap { $0 }.first { !$0.isEmpty } ?? ""
        if !name.isEmpty, let frame = value("accessibilityFrame") as? NSValue { frames[name] = frame.rectValue }
        for child in value("accessibilityChildren") as? [NSObject] ?? [] { addFrames(of: child, to: &frames) }
    }

    /// The height of what is drawn on a button's plain background.
    private func inkHeight(_ frame: CGRect, in window: NSWindow) -> CGFloat {
        guard let view = window.contentView else { return 0 }
        // Inside its rounded corners.
        let rect = view.convert(window.convertFromScreen(frame), from: nil).insetBy(dx: 2, dy: 2)
        guard let image = view.bitmapImageRepForCachingDisplay(in: rect) else { return 0 }
        view.cacheDisplay(in: rect, to: image)
        guard let plain = image.colorAt(x: 1, y: 1) else { return 0 }
        let inked = (0..<image.pixelsHigh).filter { y in
            (0..<image.pixelsWide).contains { x in
                guard let color = image.colorAt(x: x, y: y) else { return false }
                return abs(color.alphaComponent - plain.alphaComponent) > 0.05
                    || abs(color.brightnessComponent - plain.brightnessComponent) > 0.05
            }
        }
        guard let first = inked.first, let last = inked.last else { return 0 }
        return CGFloat(last - first + 1) * rect.height / CGFloat(image.pixelsHigh)
    }

    /// Runs the run loop until `done`, for `seconds` at most.
    private func pump(_ window: NSWindow, seconds: TimeInterval = 5, until done: () -> Bool) -> Bool {
        let limit = Date().addingTimeInterval(seconds)
        repeat {
            window.contentView?.layoutSubtreeIfNeeded()
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            if done() { return true }
        } while Date() < limit
        return false
    }

    /// The point sizes of the text fields' fonts.
    private func fieldSizes(in window: NSWindow) -> [Double] {
        descendants(NSTextField.self, of: window.contentView)
            .filter(\.isEditable)
            .map { Double($0.font?.pointSize ?? 0) }
    }

    private func picker(in window: NSWindow) -> NSSegmentedControl? {
        descendants(NSSegmentedControl.self, of: window.contentView).first
    }

    /// The variables list's rows, one under another.
    private func rowsHeight(in window: NSWindow) -> CGFloat {
        guard let table = descendants(NSTableView.self, of: window.contentView).first else { return 0 }
        return (0..<table.numberOfRows).reduce(0) { $0 + table.rect(ofRow: $1).height }
    }

    /// `view` and those in it, but not what a scroll view holds.
    private func outside(_ view: NSView?) -> [NSView] {
        guard let view else { return [] }
        if view is NSScrollView { return [view] }
        return [view] + view.subviews.flatMap { outside($0) }
    }

    private func descendants<Found: NSView>(_ type: Found.Type, of view: NSView?) -> [Found] {
        guard let view else { return [] }
        let own = (view as? Found).map { [$0] } ?? []
        return own + view.subviews.flatMap { descendants(type, of: $0) }
    }
}
#endif
