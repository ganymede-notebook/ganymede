#if os(macOS)
import AppKit
import SwiftUI
import XCTest

/// The hosted agent panel at a set agent text size (#1445), in an offscreen
/// window.
@MainActor
final class AgentInspectorSizeTests: XCTestCase {
    func testOpensAtTheSetSize() {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }

        let standard = transcriptHeight(of: snapshot(), at: nil)
        XCTAssertGreaterThan(standard, 0)
        XCTAssertGreaterThan(transcriptHeight(of: snapshot(), at: 24), standard * 1.2)
    }

    func testAChangeAppliesWhileShowing() {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        setAgentSize(nil)
        let window = open(snapshot())
        defer { window.close() }

        let height = settledHeight(window)
        let points = prompt(in: window)?.font?.pointSize ?? 0
        XCTAssertGreaterThan(height, 0)
        XCTAssertGreaterThan(points, 0, "no prompt field")
        let large = AgentFonts(size: 24).points(.body)

        setAgentSize(24)
        XCTAssertTrue(
            pump(window) {
                prompt(in: window)?.font.map { abs($0.pointSize - large) < 0.5 } == true
                    && transcriptHeight(in: window) > height * 1.2
            },
            "the panel kept its size: prompt \(prompt(in: window)?.font?.pointSize ?? 0), "
                + "transcript \(transcriptHeight(in: window))"
        )

        setAgentSize(nil)
        XCTAssertTrue(
            pump(window) {
                prompt(in: window)?.font?.pointSize == points
                    && abs(transcriptHeight(in: window) - height) < 1
            },
            "the panel kept the large size"
        )
    }

    /// Choosing a code font redraws an open panel (#1450). Iosevka is narrower
    /// than the system's monospace font, so long inline code takes fewer lines.
    func testACodeFontAppliesWhileShowing() throws {
        try CodeFont.useCheckoutCatalog()
        let saved = CodeFont.setting
        defer {
            CodeFont.setting = saved
            CodeFont.catalog = []
        }
        CodeFont.setting = CodeFontSetting()
        let reply = "`" + String(repeating: "load_the_data ", count: 80) + "`"
        let window = open(snapshot(text: reply))
        defer { window.close() }
        let height = settledHeight(window)
        XCTAssertGreaterThan(height, 0)

        CodeFont.setting = CodeFontSetting(font: "iosevka")
        XCTAssertEqual(CodeFont.setting.font, "iosevka")
        XCTAssertTrue(
            pump(window) { transcriptHeight(in: window) < height * 0.95 },
            "the panel kept its code font: \(transcriptHeight(in: window)) of \(height)"
        )
    }

    func testApprovalCardGrows() {
        let approval = AgentPendingApproval(
            id: "a1",
            toolName: "shell_run",
            summary: "echo sized",
            arguments: ["command": .string("echo one\necho two\necho three")]
        )
        assertCardGrows(snapshot(approval: approval))
    }

    func testEditCardGrows() {
        let edit = AgentPendingEdit(
            id: "e1",
            op: "insert",
            index: 1,
            cellId: nil,
            cellType: "code",
            originalSource: nil,
            proposedSource: "const a = 1;\nconst b = 2;\nconst c = 3;"
        )
        assertCardGrows(snapshot(edits: [edit]))
    }

    /// The largest size fits the narrowest inspector and the default one: the
    /// mode menu's longest label, and an approval with and without its session
    /// button. Content that can't fit widens the window, or its own view
    /// reaches past the edge.
    func testLargestSizeStaysInsideTheInspector() {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        setAgentSize(CodeFont.maxSize)

        for width in [InspectorController.minWidth, InspectorController.defaultWidth] {
            for canContinue in [true, false] {
                let approval = AgentPendingApproval(
                    id: "a1",
                    toolName: "shell_run",
                    summary: "echo sized",
                    arguments: ["command": .string("echo one")],
                    scope: .shell,
                    safetyValve: AgentSafetyValveNotice(
                        reason: "limit", message: "Paused after 10 runs.", canContinueAuto: canContinue
                    )
                )
                XCTAssertEqual(approval.sessionButtonTitle, canContinue ? "Continue auto-run" : nil)
                let window = open(
                    snapshot(approval: approval, scopes: [.kernel, .fileWrite, .shell]), width: width
                )
                defer { window.close() }
                XCTAssertGreaterThan(settledHeight(window), 0)

                let frames = descendants(NSView.self, of: window.contentView).map { $0.convert($0.bounds, to: nil) }
                let message = "at \(width) points, session button: \(canContinue)"
                XCTAssertGreaterThanOrEqual(frames.map(\.minX).min() ?? -1, -0.5, message)
                XCTAssertLessThanOrEqual(frames.map(\.maxX).max() ?? .infinity, width + 0.5, message)
            }
        }
    }

    func testBorderedButtonsGrow() {
        let button = { (size: Double?) -> NSSize in
            let fonts = AgentFonts(size: size)
            return NSHostingView(
                rootView: Button {} label: { fonts.buttonLabel("Allow once") }
                    .buttonStyle(.bordered)
                    .controlSize(fonts.controlSize(.small))
            ).fittingSize
        }
        XCTAssertGreaterThan(button(nil).height, 0)
        XCTAssertGreaterThan(button(CodeFont.maxSize).height, button(nil).height)
        XCTAssertGreaterThan(button(CodeFont.maxSize).width, button(nil).width)
    }

    /// The height a card adds to the transcript is larger at a larger size.
    private func assertCardGrows(
        _ withCard: AgentSnapshot, file: StaticString = #filePath, line: UInt = #line
    ) {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }

        let added = { (size: Double?) -> CGFloat in
            let carded = self.transcriptHeight(of: withCard, at: size)
            return carded - self.transcriptHeight(of: self.snapshot(), at: size)
        }
        let standard = added(nil)
        XCTAssertGreaterThan(standard, 0, "no card", file: file, line: line)
        XCTAssertGreaterThan(added(24), standard * 1.2, file: file, line: line)
    }

    /// Enough replies that the transcript is taller than its window.
    private func snapshot(
        text: String = "Load the data, clean the columns and plot the totals by month.",
        approval: AgentPendingApproval? = nil,
        edits: [AgentPendingEdit] = [],
        scopes: [AgentApprovalScope] = []
    ) -> AgentSnapshot {
        let messages = (0..<12).map { index in
            AgentMessage(
                id: "m\(index)",
                role: index % 2 == 0 ? "user" : "assistant",
                text: text,
                streaming: false,
                toolCalls: nil,
                timestamp: Double(index)
            )
        }
        return AgentSnapshot(
            enabled: true,
            messages: messages,
            pendingApproval: approval,
            pendingEdits: edits,
            sessionScopes: scopes,
            kernelLanguage: "typescript",
            modelLabel: "Test"
        )
    }

    private func setAgentSize(_ size: Double?) {
        var setting = CodeFont.setting
        setting.agentSize = size
        CodeFont.setting = setting
    }

    private func open(_ snapshot: AgentSnapshot, width: Double = 340) -> NSWindow {
        let page = PageModel()
        var state = PageState()
        state.path = "New.ipynb"
        page.update(state)
        page.updateAgent(snapshot)
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: width, height: 520),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: AgentInspectorView(page: page, agent: page.agent))
        window.setContentSize(NSSize(width: width, height: 520))
        window.orderFront(nil)
        return window
    }

    private func transcriptHeight(of snapshot: AgentSnapshot, at size: Double?) -> CGFloat {
        setAgentSize(size)
        let window = open(snapshot)
        defer { window.close() }
        return settledHeight(window)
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

    /// The transcript's height once it has stopped changing.
    private func settledHeight(_ window: NSWindow) -> CGFloat {
        var last: CGFloat = 0
        var same = 0
        _ = pump(window) {
            let height = transcriptHeight(in: window)
            same = height == last ? same + 1 : 0
            last = height
            return height > 0 && same >= 10
        }
        return last
    }

    /// The content height of the panel's largest scroll view.
    private func transcriptHeight(in window: NSWindow) -> CGFloat {
        let scrollViews = descendants(NSScrollView.self, of: window.contentView)
        let transcript = scrollViews.max { a, b in
            a.frame.width * a.frame.height < b.frame.width * b.frame.height
        }
        return transcript?.documentView?.frame.height ?? 0
    }

    private func prompt(in window: NSWindow) -> NSTextField? {
        descendants(NSTextField.self, of: window.contentView).first { $0.isEditable }
    }

    private func descendants<Found: NSView>(_ type: Found.Type, of view: NSView?) -> [Found] {
        guard let view else { return [] }
        let own = (view as? Found).map { [$0] } ?? []
        return own + view.subviews.flatMap { descendants(type, of: $0) }
    }
}
#endif
