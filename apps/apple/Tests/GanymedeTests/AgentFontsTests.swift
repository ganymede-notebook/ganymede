#if os(macOS)
import AppKit
#else
import UIKit
#endif
import CoreText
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

    // MARK: The code font (#1450)

    /// The checkout's catalog, its files registered: the test bundle has no
    /// web build to take them from.
    private func catalog() throws -> [CatalogFont] {
        let folder = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appendingPathComponent("../../../web/public/fonts")
            .standardizedFileURL
        let fonts = CodeFont.load(try Data(contentsOf: folder.appendingPathComponent("catalog.json")))
        let urls = fonts.flatMap { $0.files.map { folder.appendingPathComponent($0.file) } }
        XCTAssertFalse(urls.isEmpty)
        // A file another test registered reports an error, and stays registered.
        CTFontManagerRegisterFontURLs(urls as CFArray, .process, false, nil)
        return fonts
    }

    /// The `wght` axis's value on a variable face.
    private func axisWeight(_ font: PlatformFont) -> Double? {
        let variation = CTFontCopyVariation(font as CTFont) as? [NSNumber: NSNumber]
        return variation?[NSNumber(value: 0x7767_6874)]?.doubleValue
    }

    func testCodeTakesTheChosenFaceAtTheAgentSize() throws {
        let fonts = try catalog()
        // The code font's own size is for cells and the editor, not the panel.
        let setting = CodeFontSetting(font: "fira-code", size: 30, agentSize: 18)
        let agent = AgentFonts(setting: setting)
        for style in [Font.TextStyle.callout, .caption, .caption2] {
            let font = try XCTUnwrap(agent.codeFont(style, catalog: fonts))
            XCTAssertEqual(font.familyName, "Fira Code")
            XCTAssertEqual(Double(font.pointSize), agent.points(style), accuracy: 0.001)
        }
        XCTAssertEqual(agent, AgentFonts(setting: CodeFontSetting(font: "fira-code", agentSize: 18)))
        // With no agent size, the style's own.
        let unset = AgentFonts(setting: CodeFontSetting(font: "fira-code", size: 30))
        let font = try XCTUnwrap(unset.codeFont(.caption, catalog: fonts))
        XCTAssertEqual(Double(font.pointSize), AgentFonts().points(.caption), accuracy: 0.001)
    }

    func testSystemFontChangesNothing() throws {
        let fonts = try catalog()
        let setting = CodeFontSetting(size: 30, ligatures: false, agentSize: 18)
        XCTAssertEqual(AgentFonts(setting: setting), AgentFonts(size: 18))
        XCTAssertEqual(AgentFonts(setting: CodeFontSetting()), AgentFonts())
        XCTAssertNil(AgentFonts().codeFont(.caption, catalog: fonts))
        XCTAssertNil(AgentFonts().boldCodeFont(.caption))
        XCTAssertEqual(
            AgentFonts().font(.caption, design: .monospaced),
            Font.system(.caption, design: .monospaced)
        )
        // A chosen face the bundle doesn't have: the system's monospace too.
        let missing = AgentFonts(setting: CodeFontSetting(font: "fira-code"))
        XCTAssertNil(missing.codeFont(.caption, catalog: []))
    }

    func testFaceStyleAndLigaturesCompareUnequal() {
        let fira = AgentFonts(setting: CodeFontSetting(font: "fira-code"))
        XCTAssertNotEqual(fira, AgentFonts())
        XCTAssertNotEqual(fira, AgentFonts(setting: CodeFontSetting(font: "iosevka")))
        XCTAssertNotEqual(fira, AgentFonts(setting: CodeFontSetting(font: "fira-code", style: "alternate-letters")))
        XCTAssertNotEqual(fira, AgentFonts(setting: CodeFontSetting(font: "fira-code", ligatures: false)))
        XCTAssertEqual(fira, AgentFonts(setting: CodeFontSetting(font: "fira-code", markdown: "serif")))
    }

    func testBoldCodeIsHeavier() throws {
        let fonts = try catalog()
        let fira = AgentFonts(setting: CodeFontSetting(font: "fira-code", agentSize: 18))
        let regular = try XCTUnwrap(fira.codeFont(.callout, catalog: fonts))
        let semibold = try XCTUnwrap(fira.codeFont(.callout, weight: .semibold, catalog: fonts))
        let bold = try XCTUnwrap(fira.codeFont(.callout, weight: .bold, catalog: fonts))
        XCTAssertEqual(axisWeight(regular), 400)
        XCTAssertEqual(axisWeight(semibold), 600)
        XCTAssertEqual(axisWeight(bold), 700)
        XCTAssertEqual(bold.familyName, "Fira Code")
        // Static faces: the bold file.
        let iosevka = AgentFonts(setting: CodeFontSetting(font: "iosevka"))
        let heavy = try XCTUnwrap(iosevka.codeFont(.callout, weight: .bold, catalog: fonts))
        XCTAssertTrue(CTFontGetSymbolicTraits(heavy as CTFont).contains(.traitBold))
    }

    func testCodeFontsAreMadeOnce() throws {
        let fonts = try catalog()
        let agent = AgentFonts(setting: CodeFontSetting(font: "fira-code", agentSize: 18))
        let first = try XCTUnwrap(agent.codeFont(.caption, catalog: fonts))
        XCTAssertTrue(first === agent.codeFont(.caption, catalog: fonts))
    }

    func testInlineCodeKeepsTheChosenFace() throws {
        let code = Font.system(size: 11)
        let bold = Font.system(size: 13)
        let text = AgentMarkdownInline.attributedString(
            from: "`a` and **`b`**", codeFont: code, boldCodeFont: bold
        )
        for (word, font) in [("a", code), ("b", bold)] {
            let run = try XCTUnwrap(text.runs.first { String(text[$0.range].characters) == word })
            XCTAssertEqual(run.font, font)
            // Either intent would have SwiftUI swap the face.
            XCTAssertNotEqual(run.inlinePresentationIntent?.contains(.code), true)
            XCTAssertNotEqual(run.inlinePresentationIntent?.contains(.stronglyEmphasized), true)
        }
    }

    #if os(iOS)
    func testCodeFollowsDynamicTypeWhileNoSizeIsSet() throws {
        let fonts = try catalog()
        var agent = AgentFonts(setting: CodeFontSetting(font: "fira-code"))
        agent.typeSize = .large
        let standard = try XCTUnwrap(agent.codeFont(.callout, catalog: fonts)).pointSize
        let before = agent
        agent.typeSize = .accessibility2
        XCTAssertNotEqual(agent, before)
        XCTAssertGreaterThan(try XCTUnwrap(agent.codeFont(.callout, catalog: fonts)).pointSize, standard)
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
