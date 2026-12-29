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
