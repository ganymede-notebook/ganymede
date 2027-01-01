import SwiftUI
import XCTest
#if os(macOS)
import AppKit
#endif

/// The interface's text size (#1451): its fonts and lengths, and on the Mac
/// hosted rows and the Find field, as the sidebar has them.
@MainActor
final class InterfaceFontsTests: XCTestCase {
    func testUnsetKeepsTheSystemsFonts() {
        let fonts = InterfaceFonts()
        XCTAssertEqual(fonts.scale, 1)
        XCTAssertEqual(fonts.font(.body), .body)
        XCTAssertEqual(fonts.font(.callout), .callout)
        XCTAssertEqual(fonts.font(.caption), .caption)
        XCTAssertEqual(fonts.font(.caption2), .caption2)
        XCTAssertEqual(fonts.font(.headline), .headline)
        XCTAssertEqual(fonts.font(.title3, weight: .bold), Font.title3.weight(.bold))
        XCTAssertEqual(fonts.font(.caption, weight: .semibold), Font.caption.weight(.semibold))
        XCTAssertEqual(fonts.font(.caption, design: .monospaced), Font.system(.caption, design: .monospaced))
        XCTAssertEqual(fonts.length(7.3), 7.3)
        XCTAssertNil(fonts.rowSize)
    }

    func testASizeScalesEveryStyle() {
        let standard = InterfaceFonts()
        let doubled = InterfaceFonts(size: InterfaceFonts.defaultSize * 2)
        XCTAssertEqual(doubled.points(.body), InterfaceFonts.defaultSize * 2, accuracy: 0.001)
        for style: Font.TextStyle in [.caption, .callout, .body, .title3] {
            XCTAssertEqual(doubled.points(style), standard.points(style) * 2, accuracy: 0.001)
        }
        XCTAssertLessThan(doubled.points(.caption), doubled.points(.callout))
        XCTAssertLessThan(doubled.points(.callout), doubled.points(.body))
        XCTAssertLessThan(doubled.points(.body), doubled.points(.title3))
        XCTAssertNotEqual(doubled.font(.caption), .caption)
    }

    func testLengthsScaleToHalfPoints() {
        XCTAssertEqual(InterfaceFonts(size: InterfaceFonts.defaultSize * 2).length(24), 48)
        XCTAssertEqual(InterfaceFonts(size: InterfaceFonts.defaultSize * 1.1).length(7), 7.5)
    }

    func testCappingStopsGrowthOnly() {
        XCTAssertEqual(InterfaceFonts(size: 32).capped(at: 15).size, 15)
        XCTAssertEqual(InterfaceFonts(size: 8).capped(at: 15).size, 8)
        XCTAssertNil(InterfaceFonts().capped(at: 15).size)
    }

    func testRowSizeFollowsTheText() {
        XCTAssertEqual(InterfaceFonts(size: 11).rowSize, .small)
        XCTAssertEqual(InterfaceFonts(size: 13).rowSize, .medium)
        XCTAssertEqual(InterfaceFonts(size: 24).rowSize, .large)
    }

    func testReadsItsOwnSetting() {
        let setting = CodeFontSetting(agentSize: 20, interfaceSize: 18)
        XCTAssertEqual(InterfaceFonts(setting: setting).size, 18)
        XCTAssertNil(InterfaceFonts(setting: CodeFontSetting(agentSize: 20)).size)
    }

    #if os(macOS)
    /// Rows and the Find field follow a change while their window shows, and
    /// at the largest size stay inside the sidebar's narrowest width.
    func testAChangeAppliesWhileShowing() {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        setSize(nil)
        let window = open(Rows())
        defer { window.close() }

        XCTAssertTrue(pump(window) { rowHeight(in: window) > 0 && field(in: window) != nil })
        let height = rowHeight(in: window)
        XCTAssertEqual(field(in: window)?.font?.pointSize, NSFont.systemFontSize)
        let fieldHeight = field(in: window)?.frame.height ?? 0

        setSize(CodeFont.maxSize)
        XCTAssertTrue(
            pump(window) {
                rowHeight(in: window) > height * 1.3
                    && field(in: window)?.font?.pointSize == CGFloat(CodeFont.maxSize)
                    && (field(in: window)?.frame.height ?? 0) > fieldHeight
            },
            "kept the standard size: row \(rowHeight(in: window)) of \(height)"
        )
        let rows = descendants(NSTableRowView.self, of: window.contentView).map { $0.convert($0.bounds, to: nil) }
        XCTAssertFalse(rows.isEmpty)
        XCTAssertGreaterThanOrEqual(rows.map(\.minX).min() ?? -1, -0.5)
        XCTAssertLessThanOrEqual(rows.map(\.maxX).max() ?? .infinity, Self.width + 0.5)
        XCTAssertEqual(window.frame.width, Self.width, accuracy: 0.5, "content widened the window")

        setSize(nil)
        XCTAssertTrue(
            pump(window) {
                abs(rowHeight(in: window) - height) < 1
                    && field(in: window)?.font?.pointSize == NSFont.systemFontSize
            },
            "kept the large size: row \(rowHeight(in: window)) of \(height)"
        )
    }

    /// A text that is a list row by itself, such as "No kernels running",
    /// takes the size too, and wraps rather than being cut.
    func testATextAloneInItsRowTakesTheSizeAndWraps() {
        func height(_ text: String, at size: Double?) -> CGFloat {
            let list = List { InterfaceRowText(text) }
                .listStyle(.sidebar)
                // As `followingInterfaceSize` does: the list replaces a row's
                // font only when it is the list's own.
                .interfaceText()
                .environment(\.sidebarRowSize, .small)
                .environment(\.interfaceFonts, InterfaceFonts(size: size))
            let window = open(list)
            defer { window.close() }
            _ = pump(window) { rowHeight(in: window) > 0 }
            // Let the row take its height.
            RunLoop.current.run(until: Date().addingTimeInterval(0.3))
            return rowHeight(in: window)
        }
        let standard = height("No files", at: nil)
        XCTAssertGreaterThan(standard, 0)
        XCTAssertEqual(height("No kernels running", at: nil), standard, accuracy: 0.5)
        // A line of 32-point text is about 38 points tall.
        let line = height("No files", at: 32)
        XCTAssertGreaterThan(line, max(37, standard * 1.2))
        XCTAssertGreaterThan(height("No kernels running", at: 32), line + 30)
    }

    /// Views under `followingInterfaceSize` get the setting's fonts and row
    /// size, and the ones chosen in System Settings again without it.
    func testFollowingSetsTheFontsAndRowSize() {
        final class Seen { var fonts: InterfaceFonts?; var row: SidebarRowSize? }
        struct Probe: View {
            let seen: Seen
            @Environment(\.interfaceFonts) private var fonts
            @Environment(\.sidebarRowSize) private var row
            var body: some View {
                seen.fonts = fonts
                seen.row = row
                return Color.clear
            }
        }
        struct Root: View {
            let seen: Seen
            @State private var fonts = InterfaceFonts(setting: CodeFont.setting)
            var body: some View { Probe(seen: seen).followingInterfaceSize($fonts) }
        }
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        for system in [SidebarRowSize.small, .large] {
            for (size, row) in [(nil, system), (8, .small), (13, .medium), (32, .large)] as [(Double?, SidebarRowSize)] {
                setSize(size)
                let seen = Seen()
                let host = NSHostingView(rootView: Root(seen: seen).environment(\.sidebarRowSize, system))
                host.frame = NSRect(x: 0, y: 0, width: 100, height: 100)
                host.layoutSubtreeIfNeeded()
                XCTAssertEqual(seen.fonts, InterfaceFonts(size: size))
                XCTAssertEqual(seen.row, row, "at \(size ?? 0)")
            }
        }
    }

    /// With a size, a row's symbol and title stand side by side, each at its
    /// own width: a sidebar's `Label` would run the title into the symbol.
    func testASizedLabelKeepsItsSymbolClearOfItsTitle() {
        let fonts = InterfaceFonts(size: 32)
        func width(_ view: some View) -> CGFloat {
            NSHostingView(rootView: view.fixedSize().environment(\.interfaceFonts, fonts)).fittingSize.width
        }
        let symbol = width(Image(systemName: "folder").font(.system(size: 32)))
        let title = width(Text("Data").font(.system(size: 32)))
        XCTAssertGreaterThan(symbol, 20)
        XCTAssertEqual(
            width(InterfaceLabel(title: "Data", systemImage: "folder")), symbol + fonts.length(5) + title, accuracy: 1)
    }

    /// A row's symbol has the tint, except where a `Label`'s hasn't: on a
    /// selected row and in a window that isn't active.
    func testASymbolHasTheTintUnlessSelectedOrInactive() throws {
        func hasTint(_ prominence: BackgroundProminence, active: Bool) throws -> Bool {
            let label = InterfaceLabel(title: "Data", systemImage: "folder.fill")
                .tint(Color(red: 1, green: 0, blue: 0))
                .environment(\.interfaceFonts, InterfaceFonts(size: 32))
                .environment(\.backgroundProminence, prominence)
                .environment(\.appearsActive, active)
            let bitmap = NSBitmapImageRep(cgImage: try XCTUnwrap(ImageRenderer(content: label).cgImage))
            for x in 0..<bitmap.pixelsWide {
                for y in 0..<bitmap.pixelsHigh {
                    guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
                    if color.alphaComponent > 0.9, color.redComponent > 0.8, color.greenComponent < 0.3 { return true }
                }
            }
            return false
        }
        XCTAssertTrue(try hasTint(.standard, active: true))
        XCTAssertFalse(try hasTint(.increased, active: true))
        XCTAssertFalse(try hasTint(.standard, active: false))
    }

    /// The Reference tab's filter is as tall as its text needs, both when the
    /// size changes while it shows and when it is set before (#1605).
    func testTheReferenceFilterIsAsTallAsItsText() {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        setSize(nil)
        let window = open(ReferenceFilter())
        defer { window.close() }
        XCTAssertTrue(pump(window) { fieldHeight(in: window) > 0 })
        let standard = fieldHeight(in: window)

        setSize(CodeFont.maxSize)
        assertTall(window, over: standard, "changed while showing")

        let large = open(ReferenceFilter())
        defer { large.close() }
        assertTall(large, over: standard, "set before showing")
    }

    /// A tab switch or a terminal may take the keyboard from the Reference
    /// tab's filter, but not from Find's field.
    func testOnlyFindsFieldKeepsTheKeyboard() throws {
        /// Whether `view`'s field, while typed in, keeps the keyboard, and
        /// whether a tab switch moves it on.
        func typing(in view: some View) throws -> (keeps: Bool, tabSwitchMoves: Bool) {
            let window = open(view)
            defer { window.close() }
            XCTAssertTrue(pump(window) { field(in: window) != nil })
            let shown = try XCTUnwrap(field(in: window))
            XCTAssertTrue(window.makeFirstResponder(shown))
            // The field editor has the keyboard, as while typing.
            XCTAssertTrue(window.firstResponder is NSTextView)
            return (
                WorkspaceTabs.isFindFieldResponder(in: window),
                WorkspaceTabs.tabSwitchMovesKeyboard(
                    from: window.firstResponder, in: window, ownedByOldTab: false))
        }
        let filter = try typing(in: ReferenceFilter())
        XCTAssertFalse(filter.keeps)
        XCTAssertTrue(filter.tabSwitchMoves)
        let find = try typing(
            in: FindField(prompt: "Find", text: .constant(""), focusRequest: .constant(FindFocusRequest())))
        XCTAssertTrue(find.keeps)
        XCTAssertFalse(find.tabSwitchMoves)
    }

    /// The Reference tab's filter writes its query as it is typed in, Escape
    /// empties both, and it shows a query set elsewhere.
    func testTheReferenceFilterFollowsItsQuery() throws {
        let query = Query()
        let window = open(QueriedFilter(query: query))
        defer { window.close() }
        XCTAssertTrue(pump(window) { field(in: window) != nil })
        let shown = try XCTUnwrap(field(in: window))
        XCTAssertTrue(window.makeFirstResponder(shown))
        let editor = try XCTUnwrap(shown.currentEditor() as? NSTextView)

        editor.insertText("plot", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertTrue(pump(window) { query.text == "plot" }, query.text)

        editor.doCommand(by: #selector(NSResponder.cancelOperation(_:)))
        XCTAssertTrue(
            pump(window) { query.text.isEmpty && shown.stringValue.isEmpty },
            "\(query.text), \(shown.stringValue)")

        query.text = "axes"
        XCTAssertTrue(pump(window) { shown.stringValue == "axes" }, shown.stringValue)
    }

    /// While no size is set a row keeps the line limit of its place.
    func testAnUnsizedRowKeepsItsLineLimit() {
        func height(_ title: String) -> CGFloat {
            let row = InterfaceTitleRow(title: title, systemImage: "bolt.fill") { Text("Deno") }
            return NSHostingView(rootView: row.lineLimit(1).frame(width: Self.width)).fittingSize.height
        }
        XCTAssertGreaterThan(height("A"), 0)
        XCTAssertEqual(height("A notebook with a very long name"), height("A"), accuracy: 0.5)
    }

    /// In the sidebar's narrowest width what stands beside a long title shows
    /// whole or not at all, and stays while no size is set.
    func testARowsEndShowsWholeOrNotAtAll() {
        final class EndView: NSView {}
        struct End: NSViewRepresentable {
            func makeNSView(context: Context) -> EndView { EndView() }
            func updateNSView(_ view: EndView, context: Context) {}
        }
        func endWidth(at size: Double?, title: String = "A notebook with a very long name") -> CGFloat? {
            let row = InterfaceTitleRow(title: title, systemImage: "bolt.fill") {
                End().frame(width: 40, height: 10)
            }
            let window = open(row.environment(\.interfaceFonts, InterfaceFonts(size: size)))
            defer { window.close() }
            _ = pump(window) { !descendants(EndView.self, of: window.contentView).isEmpty }
            return descendants(EndView.self, of: window.contentView).first { $0.frame.width > 0 }?.frame.width
        }
        XCTAssertEqual(endWidth(at: nil) ?? 0, 40, accuracy: 0.5)
        XCTAssertEqual(endWidth(at: 13) ?? 0, 40, accuracy: 0.5)
        XCTAssertNil(endWidth(at: 32))
        // A short title leaves it room.
        XCTAssertEqual(endWidth(at: 32, title: "A") ?? 0, 40, accuracy: 0.5)
    }

    /// The sidebar's narrowest width.
    private static let width: CGFloat = 180

    private struct Rows: View {
        @State private var fonts = InterfaceFonts(setting: CodeFont.setting)

        var body: some View {
            VStack {
                FindField(prompt: "Find", text: .constant(""), focusRequest: .constant(FindFocusRequest()))
                List {
                    // Short, so its height is one line's at either size.
                    FolderRowLabel(name: "Data", isExpanded: .constant(false))
                    FolderRowLabel(
                        name: "A folder whose name is far too long for the sidebar",
                        isExpanded: .constant(false)
                    )
                }
                .listStyle(.sidebar)
            }
            .followingInterfaceSize($fonts)
        }
    }

    private struct ReferenceFilter: View {
        @State private var fonts = InterfaceFonts(setting: CodeFont.setting)
        @State private var query = ""

        var body: some View {
            VStack {
                ReferenceFilterField(query: $query)
                Spacer()
            }
            .followingInterfaceSize($fonts)
        }
    }

    private final class Query: ObservableObject {
        @Published var text = ""
    }

    private struct QueriedFilter: View {
        @ObservedObject var query: Query

        var body: some View {
            VStack {
                ReferenceFilterField(query: $query.text)
                Spacer()
            }
        }
    }

    private func fieldHeight(in window: NSWindow) -> CGFloat {
        field(in: window)?.frame.height ?? 0
    }

    /// The field is well over `standard` tall, and as tall as it asks to be.
    private func assertTall(_ window: NSWindow, over standard: CGFloat, _ when: String) {
        XCTAssertTrue(
            pump(window) {
                guard let shown = field(in: window) else { return false }
                return shown.frame.height >= standard * 1.5
                    && abs(shown.frame.height - shown.intrinsicContentSize.height) <= 1
            },
            "\(when): \(fieldHeight(in: window)), \(standard) with no size set")
        XCTAssertEqual(
            fieldHeight(in: window), field(in: window)?.intrinsicContentSize.height ?? 0, accuracy: 1, when)
    }

    private func setSize(_ size: Double?) {
        var setting = CodeFont.setting
        setting.interfaceSize = size
        CodeFont.setting = setting
    }

    private func open(_ view: some View) -> NSWindow {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: Self.width, height: 520),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: view)
        window.setContentSize(NSSize(width: Self.width, height: 520))
        window.orderFront(nil)
        return window
    }

    /// Runs the run loop until `done`, for five seconds at most.
    private func pump(_ window: NSWindow, until done: () -> Bool) -> Bool {
        let limit = Date().addingTimeInterval(5)
        repeat {
            window.contentView?.layoutSubtreeIfNeeded()
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            if done() { return true }
        } while Date() < limit
        return false
    }

    private func rowHeight(in window: NSWindow) -> CGFloat {
        guard let table = descendants(NSTableView.self, of: window.contentView).first,
              table.numberOfRows > 0
        else { return 0 }
        return table.rect(ofRow: 0).height
    }

    private func field(in window: NSWindow) -> FindNSTextField? {
        descendants(FindNSTextField.self, of: window.contentView).first
    }

    private func descendants<Found: NSView>(_ type: Found.Type, of view: NSView?) -> [Found] {
        guard let view else { return [] }
        let own = (view as? Found).map { [$0] } ?? []
        return own + view.subviews.flatMap { descendants(type, of: $0) }
    }
    #endif
}
