#if os(iOS)
import SwiftUI
import XCTest

/// The agent panel's buttons on iPad and iPhone at a set agent text size
/// (#1472).
@MainActor
final class AgentInspectorTouchSizeTests: XCTestCase {
    /// The width inside an edit card in the narrowest inspector: less the
    /// padding of 10 on each side of `AgentInspectorView.transcript`'s stack
    /// and the same again in `AgentInspectorView.editCard`.
    private let cardWidth = CGFloat(InspectorController.minWidth) - 2 * 10 - 2 * 10

    func testAcceptAndRejectStackAtALargeSizeInANarrowPanel() {
        let fonts = AgentFonts(size: CodeFont.maxSize)
        let accept = size(self.accept(fonts), width: cardWidth, fonts: fonts)
        let reject = size(self.reject(fonts), width: cardWidth, fonts: fonts)
        let stacked = accept.height + 6 + reject.height

        // The check can tell: the two don't fit side by side, and a plain
        // row of them has another height.
        let natural = size(self.accept(fonts), width: 600, fonts: fonts).width
            + size(self.reject(fonts), width: 600, fonts: fonts).width
        XCTAssertGreaterThan(natural + 6, cardWidth)
        let row = size(
            HStack(spacing: 6) {
                self.accept(fonts)
                self.reject(fonts)
            },
            width: cardWidth, fonts: fonts
        )
        XCTAssertGreaterThan(abs(row.height - stacked), 8)

        let buttons = size(AgentEditButtons { _ in }, width: cardWidth, fonts: fonts)
        XCTAssertEqual(buttons.height, stacked, accuracy: 1)
    }

    /// The panel's own edit card stacks them too. Its other parts are the
    /// same height either way, so the card is measured beside two built here,
    /// one with the buttons stacked and one with a plain row.
    func testTheEditCardStacksThemInTheNarrowestPanel() {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        var setting = CodeFont.setting
        setting.agentSize = CodeFont.maxSize
        CodeFont.setting = setting
        let fonts = AgentFonts(setting: CodeFont.setting)
        XCTAssertEqual(fonts.size, CodeFont.maxSize)

        // Without a source, the card is its header and its buttons.
        let edit = AgentPendingEdit(
            id: "e1", op: "delete", index: 1, cellId: nil, cellType: "code",
            originalSource: nil, proposedSource: nil
        )
        let without = transcriptHeight(edits: [])
        XCTAssertGreaterThan(without, 0)
        // Less the transcript's spacing between its rows.
        let card = transcriptHeight(edits: [edit]) - without - 10

        let stacked = cardHeight(edit, fonts: fonts) {
            VStack(alignment: .leading, spacing: 6) {
                self.accept(fonts)
                self.reject(fonts)
            }
        }
        let row = cardHeight(edit, fonts: fonts) {
            HStack(spacing: 6) {
                self.accept(fonts)
                self.reject(fonts)
            }
        }
        XCTAssertGreaterThan(abs(row - stacked), 8)
        XCTAssertEqual(card, stacked, accuracy: 2)
    }

    func testAcceptAndRejectShareARowWhereTheyFit() {
        for (fonts, width) in [(AgentFonts(size: CodeFont.maxSize), CGFloat(600)), (AgentFonts(), cardWidth)] {
            let accept = size(self.accept(fonts), width: width, fonts: fonts)
            let reject = size(self.reject(fonts), width: width, fonts: fonts)
            let buttons = size(AgentEditButtons { _ in }, width: width, fonts: fonts)
            XCTAssertEqual(buttons.height, max(accept.height, reject.height), accuracy: 1, "width \(width)")
        }
    }

    func testNewDoesNotShrinkWhenASizeIsFirstSet() {
        let unset = AgentFonts()
        let standard = AgentFonts(size: AgentFonts.defaultSize)
        let before = size(AgentNewButton {}, width: 600, fonts: unset)
        let after = size(AgentNewButton {}, width: 600, fonts: standard)
        XCTAssertGreaterThan(before.width, 0)
        XCTAssertEqual(after.width, before.width, accuracy: 1)
        XCTAssertEqual(after.height, before.height, accuracy: 1)

        // The check can tell: a `.caption2` label makes a narrower button.
        let caption = size(
            Button {
            } label: {
                standard.buttonLabel("New", .caption2)
            }
            .buttonStyle(.bordered)
            .controlSize(standard.controlSize(.mini))
            .fixedSize(),
            width: 600, fonts: standard
        )
        XCTAssertLessThan(caption.width, after.width - 3)
    }

    func testNewGrowsWithTheSize() {
        let standard = AgentFonts(size: AgentFonts.defaultSize)
        let large = AgentFonts(size: CodeFont.maxSize)
        let before = size(AgentNewButton {}, width: 600, fonts: standard)
        let after = size(AgentNewButton {}, width: 600, fonts: large)
        XCTAssertGreaterThan(after.width, before.width)
        XCTAssertGreaterThan(after.height, before.height)
    }

    /// Accept as `AgentEditButtons` styles it.
    private func accept(_ fonts: AgentFonts) -> some View {
        Button {
        } label: {
            fonts.buttonLabel("Accept")
        }
        .buttonStyle(.borderedProminent)
        .controlSize(fonts.controlSize(.small))
    }

    /// Reject as `AgentEditButtons` styles it.
    private func reject(_ fonts: AgentFonts) -> some View {
        Button {
        } label: {
            fonts.buttonLabel("Reject")
        }
        .buttonStyle(.bordered)
        .controlSize(fonts.controlSize(.small))
    }

    /// The height of an edit card with `buttons` in the narrowest panel, laid
    /// out as `AgentInspectorView.editCard` does without a source.
    private func cardHeight(
        _ edit: AgentPendingEdit, fonts: AgentFonts, @ViewBuilder buttons: () -> some View
    ) -> CGFloat {
        let card = VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(edit.title)
                    .font(fonts.font(.caption).weight(.semibold))
                Spacer(minLength: 4)
                Button("Jump") {}
                    .buttonStyle(.borderless)
                    .controlSize(fonts.controlSize(.small))
                    .font(fonts.font(.caption))
            }
            buttons()
        }
        return size(card, width: cardWidth, fonts: fonts).height + 2 * 10
    }

    /// The content height of the panel's transcript in the narrowest
    /// inspector, once it has stopped changing.
    private func transcriptHeight(edits: [AgentPendingEdit]) -> CGFloat {
        let page = PageModel()
        var state = PageState()
        state.path = "New.ipynb"
        page.update(state)
        page.updateAgent(
            AgentSnapshot(
                enabled: true,
                messages: [
                    // Taller than the window, whatever the card adds.
                    AgentMessage(
                        id: "m", role: "assistant",
                        text: String(repeating: "Load the data and plot the totals. ", count: 40),
                        streaming: false, toolCalls: nil, timestamp: 0
                    )
                ],
                pendingApproval: nil, pendingEdits: edits, sessionScopes: [],
                kernelLanguage: "typescript", modelLabel: "Test"
            ))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: InspectorController.minWidth, height: 700))
        window.rootViewController = UIHostingController(
            rootView: AgentInspectorView(page: page, agent: page.agent).dynamicTypeSize(.large)
        )
        window.isHidden = false
        defer { window.isHidden = true }

        @MainActor func heights(_ view: UIView) -> [CGFloat] {
            ((view as? UIScrollView).map { [$0.contentSize.height] } ?? []) + view.subviews.flatMap { heights($0) }
        }
        var last: CGFloat = 0
        var same = 0
        let limit = Date().addingTimeInterval(5)
        while same < 10, Date() < limit {
            window.layoutIfNeeded()
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            let height = heights(window).max() ?? 0
            same = height > 0 && height == last ? same + 1 : 0
            last = height
        }
        return last
    }

    /// The size a view takes when offered `width`, at the standard text size.
    private func size(_ view: some View, width: CGFloat, fonts: AgentFonts) -> CGSize {
        let host = UIHostingController(
            rootView: view
                .environment(\.agentFonts, fonts)
                .dynamicTypeSize(.large)
        )
        return host.sizeThatFits(in: CGSize(width: width, height: 10_000))
    }
}
#endif
