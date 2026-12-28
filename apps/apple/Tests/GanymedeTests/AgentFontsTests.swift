#if os(macOS)
import AppKit
#else
import UIKit
#endif
import SwiftUI
import XCTest

/// The agent panel's text size (#1445).
@MainActor
final class AgentFontsTests: XCTestCase {
    private var standard: Double {
        #if os(macOS)
        12
        #else
        16
        #endif
    }

    func testPoints() {
        XCTAssertEqual(AgentFonts.defaultSize, standard)
        let unset = AgentFonts()
        XCTAssertEqual(unset.scale, 1)
        XCTAssertEqual(unset.points(.callout), standard)
        let large = AgentFonts(size: 24)
        XCTAssertEqual(large.scale, 24 / standard)
        XCTAssertEqual(large.points(.callout), 24, accuracy: 0.001)
        XCTAssertEqual(large.points(.caption), unset.points(.caption) * 24 / standard, accuracy: 0.001)
    }

    func testStylesKeepTheirOrder() {
        let fonts = AgentFonts(size: 24)
        let ascending: [Font.TextStyle] = [.caption2, .caption, .subheadline, .callout, .headline, .title2]
        let points = ascending.map { fonts.points($0) }
        XCTAssertEqual(points, points.sorted())
        XCTAssertLessThan(fonts.points(.caption), fonts.points(.callout))
        XCTAssertLessThan(fonts.points(.callout), fonts.points(.title2))
    }

    func testControlSizeSteps() {
        let at = { (scale: Double) in AgentFonts(size: AgentFonts.defaultSize * scale) }
        XCTAssertEqual(AgentFonts().controlSize(.small), .small)
        XCTAssertEqual(at(1.2).controlSize(.small), .small)
        XCTAssertEqual(at(1.25).controlSize(.small), .regular)
        XCTAssertEqual(at(1.25).controlSize(.mini), .small)
        XCTAssertEqual(at(1.6).controlSize(.mini), .regular)
        XCTAssertEqual(at(1.6).controlSize(.small), .large)
        XCTAssertEqual(at(2).controlSize(.regular), .large)
    }

    #if os(iOS)
    /// The stepper's first step is from the size on screen, which follows the
    /// person's text size while none is set.
    func testStepperStartsAtThePersonsTextSize() {
        let traits = { (category: UIContentSizeCategory) in
            UITraitCollection(preferredContentSizeCategory: category)
        }
        let accessibility = traits(.accessibilityMedium)
        let callout = UIFont.preferredFont(forTextStyle: .callout, compatibleWith: accessibility).pointSize
        XCTAssertGreaterThan(callout, 17)
        XCTAssertEqual(AgentFonts.startingSize(accessibility), min(32, Double(callout).rounded()))
        XCTAssertEqual(AgentFonts.startingSize(traits(.large)), standard)
        XCTAssertEqual(AgentFonts.startingSize(traits(.accessibilityExtraExtraExtraLarge)), 32)
        // What a size is measured against doesn't move.
        XCTAssertEqual(AgentFonts.defaultSize, standard)
    }
    #endif

    func testButtonTextGrowsToALimit() {
        XCTAssertNil(AgentFonts().buttonPoints())
        let slightly = AgentFonts(size: AgentFonts.defaultSize + 1)
        XCTAssertEqual(slightly.buttonPoints(.caption2), slightly.points(.caption2))
        let unset = AgentFonts().points(.subheadline)
        XCTAssertGreaterThan(AgentFonts(size: AgentFonts.defaultSize * 1.25).buttonPoints() ?? 0, unset * 1.2)
        XCTAssertEqual(AgentFonts(size: 32).buttonPoints(at: .large), AgentFonts.maxButtonPoints)
        XCTAssertLessThan(AgentFonts(size: 8).buttonPoints() ?? 0, AgentFonts().points(.subheadline))
    }

    #if os(iOS)
    /// With large system text, the limit isn't below the size on screen.
    func testButtonLimitFollowsThePersonsTextSize() throws {
        let fonts = AgentFonts(size: 32)
        let traits = UITraitCollection(preferredContentSizeCategory: .accessibilityLarge)
        let current = UIFont.preferredFont(forTextStyle: .subheadline, compatibleWith: traits).pointSize
        XCTAssertGreaterThan(Double(current), AgentFonts.maxButtonPoints)
        let points = try XCTUnwrap(fonts.buttonPoints(at: .accessibility2))
        XCTAssertEqual(points, min(Double(current), fonts.points(.subheadline)))
        XCTAssertGreaterThan(points, AgentFonts.maxButtonPoints)
    }
    #endif

    func testStepperCountsFromItsStart() {
        @MainActor final class Setting { var size: Double? }
        let setting = Setting()
        let stepper = Binding(get: { setting.size }, set: { setting.size = $0 }).starting(at: 12)
        XCTAssertEqual(stepper.wrappedValue, 12)
        XCTAssertNil(setting.size)
        stepper.wrappedValue += 1
        XCTAssertEqual(setting.size, 13)
        XCTAssertEqual(stepper.wrappedValue, 13)
        setting.size = nil
        XCTAssertEqual(stepper.wrappedValue, 12)
    }

    #if os(macOS)
    func testStepperStartsAtTheStandardSize() {
        XCTAssertEqual(AgentFonts.startingSize, 12)
    }

    func testReplyGrowsWithTheSize() {
        let markdown = """
            ## Plan

            - Load the CSV
            - Plot the totals

            | Cell | Kind |
            |---|---|
            | 0 | code |

            ```ts
            const rows = await load('data.csv');
            ```
            """
        let height = { (size: Double?) in
            NSHostingView(
                rootView: AgentMarkdownView(markdown: markdown)
                    .environment(\.agentFonts, AgentFonts(size: size))
                    .frame(width: 320)
            ).fittingSize.height
        }
        XCTAssertGreaterThan(height(24), height(nil))
    }
    #endif
}
