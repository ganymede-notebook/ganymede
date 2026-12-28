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

    override func tearDown() {
        CodeFont.catalog = []
        super.tearDown()
    }

    /// The `wght` axis's value on a variable face.
    private func axisWeight(_ font: PlatformFont) -> Double? {
        let variation = CTFontCopyVariation(font as CTFont) as? [NSNumber: NSNumber]
        return variation?[NSNumber(value: 0x7767_6874)]?.doubleValue
    }

    func testCodeTakesTheChosenFaceAtTheAgentSize() throws {
        try CodeFont.useCheckoutCatalog()
        // The code font's own size is for cells and the editor, not the panel.
        let setting = CodeFontSetting(font: "fira-code", size: 30, agentSize: 18)
        let agent = AgentFonts(setting: setting)
        for style in [Font.TextStyle.callout, .caption, .caption2] {
            let font = try XCTUnwrap(agent.codeFont(style))
            XCTAssertEqual(font.familyName, "Fira Code")
            XCTAssertEqual(Double(font.pointSize), agent.points(style), accuracy: 0.001)
        }
        XCTAssertEqual(agent, AgentFonts(setting: CodeFontSetting(font: "fira-code", agentSize: 18)))
        // With no agent size, the style's own.
        let unset = AgentFonts(setting: CodeFontSetting(font: "fira-code", size: 30))
        let font = try XCTUnwrap(unset.codeFont(.caption))
        XCTAssertEqual(Double(font.pointSize), AgentFonts().points(.caption), accuracy: 0.001)
    }

    func testSystemFontChangesNothing() throws {
        try CodeFont.useCheckoutCatalog()
        let setting = CodeFontSetting(size: 30, ligatures: false, agentSize: 18)
        XCTAssertEqual(AgentFonts(setting: setting), AgentFonts(size: 18))
        XCTAssertEqual(AgentFonts(setting: CodeFontSetting()), AgentFonts())
        XCTAssertNil(AgentFonts().codeFont(.caption))
        XCTAssertNil(AgentFonts().codeFaces(.caption))
        XCTAssertEqual(
            AgentFonts().font(.caption, design: .monospaced),
            Font.system(.caption, design: .monospaced)
        )
        // A chosen face the bundle doesn't have: the system's monospace too.
        CodeFont.catalog = []
        let missing = AgentFonts(setting: CodeFontSetting(font: "fira-code"))
        XCTAssertNil(missing.codeFont(.caption))
        XCTAssertNil(missing.codeFaces(.caption))
        XCTAssertEqual(
            missing.font(.caption, design: .monospaced), Font.system(.caption, design: .monospaced)
        )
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
        try CodeFont.useCheckoutCatalog()
        let fira = AgentFonts(setting: CodeFontSetting(font: "fira-code", agentSize: 18))
        let regular = try XCTUnwrap(fira.codeFont(.callout))
        let semibold = try XCTUnwrap(fira.codeFont(.callout, weight: .semibold))
        let bold = try XCTUnwrap(fira.codeFont(.callout, weight: .bold))
        XCTAssertEqual(axisWeight(regular), 400)
        XCTAssertEqual(axisWeight(semibold), 600)
        XCTAssertEqual(axisWeight(bold), 700)
        XCTAssertEqual(bold.familyName, "Fira Code")
        // Static faces: the bold file.
        let iosevka = AgentFonts(setting: CodeFontSetting(font: "iosevka"))
        let heavy = try XCTUnwrap(iosevka.codeFont(.callout, weight: .bold))
        XCTAssertTrue(CTFontGetSymbolicTraits(heavy as CTFont).contains(.traitBold))
    }

    func testCodeFontsAreMadeOnce() throws {
        try CodeFont.useCheckoutCatalog()
        let agent = AgentFonts(setting: CodeFontSetting(font: "fira-code", agentSize: 18))
        let first = try XCTUnwrap(agent.codeFont(.caption))
        XCTAssertTrue(first === agent.codeFont(.caption))
    }

    func testMonospacedTextIsInTheChosenFace() throws {
        try CodeFont.useCheckoutCatalog()
        let agent = AgentFonts(setting: CodeFontSetting(font: "fira-code", agentSize: 18))
        let face = try XCTUnwrap(agent.codeFont(.caption))
        XCTAssertEqual(agent.font(.caption, design: .monospaced), Font(face as CTFont))
        let semibold = try XCTUnwrap(agent.codeFont(.callout, weight: .semibold))
        XCTAssertEqual(agent.font(.callout, design: .monospaced, weight: .semibold), Font(semibold as CTFont))
        // Text that isn't code stays in the system font.
        XCTAssertEqual(agent.font(.caption), AgentFonts(size: 18).font(.caption))
    }

    func testItalicCodeStaysInTheFamily() throws {
        try CodeFont.useCheckoutCatalog()
        let isItalic = { (font: PlatformFont) in
            CTFontGetSymbolicTraits(font as CTFont).contains(.traitItalic)
        }
        for (id, family, italic) in [
            ("jetbrains-mono", "JetBrains Mono", true), ("iosevka", "Iosevka", true), ("fira-code", "Fira Code", false),
        ] {
            let agent = AgentFonts(setting: CodeFontSetting(font: id, agentSize: 18))
            let font = try XCTUnwrap(agent.codeFont(.callout, italic: true), id)
            XCTAssertEqual(font.familyName, family)
            XCTAssertEqual(isItalic(font), italic, id)
            XCTAssertFalse(isItalic(try XCTUnwrap(agent.codeFont(.callout), id)), id)
        }
    }

    private let faces = AgentCodeFaces(
        bold: .system(size: 13), italic: .system(size: 14), boldItalic: .system(size: 15)
    )

    func testInlineCodeKeepsTheChosenFace() throws {
        let code = Font.system(size: 11)
        let text = AgentMarkdownInline.attributedString(
            from: "`a`, **`b`**, *`c`*, ***`d`***", codeFont: code, codeFaces: faces
        )
        for (word, font) in [("a", code), ("b", faces.bold), ("c", faces.italic), ("d", faces.boldItalic)] {
            let run = try XCTUnwrap(text.runs.first { String(text[$0.range].characters) == word }, word)
            XCTAssertEqual(run.font, font, word)
            // Any intent would have SwiftUI swap the face.
            XCTAssertTrue(run.inlinePresentationIntent?.isEmpty ?? true, word)
        }
    }

    func testHighlightedCodeKeepsTheChosenFace() throws {
        let palette = NotebookSyntaxPalette.light(editorNumber: SidebarRGB(red: 1, green: 2, blue: 3))
        let spans = [
            AgentCodeHighlightSpan(range: NSRange(location: 0, length: 3), name: "keyword", pattern: 0),
            AgentCodeHighlightSpan(range: NSRange(location: 4, length: 3), name: "comment", pattern: 0),
        ]
        let text = try XCTUnwrap(
            palette.attributedString("let //c", spans: spans, boldFont: .system(size: 11), faces: faces))
        for (word, font) in [("let", faces.bold), ("//c", faces.italic)] {
            let run = try XCTUnwrap(text.runs.first { String(text[$0.range].characters) == word }, word)
            XCTAssertEqual(run.font, font, word)
            XCTAssertNil(run.inlinePresentationIntent, word)
        }
    }

    /// What fences, approval cards and tool cards show.
    func testHighlightedCodeTakesItsWeightsFromThePanel() throws {
        try CodeFont.useCheckoutCatalog()
        let palette = NotebookSyntaxPalette.light(editorNumber: SidebarRGB(red: 1, green: 2, blue: 3))
        let runFont = { (word: String, fonts: AgentFonts) throws -> Font? in
            let text = try XCTUnwrap(
                AgentHighlightedCodeView.highlighted(
                    "return 1  # why", language: "python", fonts: fonts, style: .caption, palette: palette),
                "Python didn't highlight")
            return try XCTUnwrap(text.runs.first { String(text[$0.range].characters) == word }, word).font
        }
        let chosen = AgentFonts(setting: CodeFontSetting(font: "jetbrains-mono", agentSize: 18))
        let bold = try XCTUnwrap(chosen.codeFont(.caption, weight: .bold))
        let italic = try XCTUnwrap(chosen.codeFont(.caption, italic: true))
        XCTAssertNotEqual(bold, italic)
        XCTAssertEqual(try runFont("return", chosen), Font(bold as CTFont))
        XCTAssertEqual(try runFont("# why", chosen), Font(italic as CTFont))
        // The system's: a weight of the panel's font, and an italic intent.
        let system = AgentFonts(size: 18)
        XCTAssertEqual(
            try runFont("return", system), system.font(.caption, design: .monospaced).weight(.bold))
        XCTAssertNil(try runFont("# why", system))
    }

    #if os(iOS)
    func testCodeFollowsDynamicTypeWhileNoSizeIsSet() throws {
        try CodeFont.useCheckoutCatalog()
        var agent = AgentFonts(setting: CodeFontSetting(font: "fira-code"))
        agent.typeSize = .large
        let standard = try XCTUnwrap(agent.codeFont(.callout)).pointSize
        let before = agent
        agent.typeSize = .accessibility2
        XCTAssertNotEqual(agent, before)
        XCTAssertGreaterThan(try XCTUnwrap(agent.codeFont(.callout)).pointSize, standard)
    }

    /// The panel gives its code fonts the text size it shows at. A long fence
    /// is nearly all the transcript's height, so only its font can grow it.
    func testPanelCodeFollowsDynamicType() throws {
        try CodeFont.useCheckoutCatalog()
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        CodeFont.setting = CodeFontSetting(font: "fira-code")
        XCTAssertEqual(CodeFont.setting.font, "fira-code")

        let lines = (0..<60).map { "line \($0)" }.joined(separator: "\n")
        let page = PageModel()
        var state = PageState()
        state.path = "New.ipynb"
        page.update(state)
        page.updateAgent(
            AgentSnapshot(
                enabled: true,
                messages: [
                    AgentMessage(
                        id: "m", role: "assistant", text: "```\n\(lines)\n```", streaming: false,
                        toolCalls: nil, timestamp: 0
                    )
                ],
                pendingApproval: nil, pendingEdits: [], sessionScopes: [],
                kernelLanguage: "typescript", modelLabel: "Test"
            ))
        let height = { (typeSize: DynamicTypeSize) -> CGFloat in
            let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 320, height: 700))
            window.rootViewController = UIHostingController(
                rootView: AgentInspectorView(page: page, agent: page.agent).dynamicTypeSize(typeSize)
            )
            window.isHidden = false
            defer { window.isHidden = true }
            for _ in 0..<25 {
                window.layoutIfNeeded()
                RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            }
            @MainActor func heights(_ view: UIView) -> [CGFloat] {
                ((view as? UIScrollView).map { [$0.contentSize.height] } ?? []) + view.subviews.flatMap { heights($0) }
            }
            return heights(window).max() ?? 0
        }
        let standard = height(.large)
        XCTAssertGreaterThan(standard, 60 * 10)
        XCTAssertGreaterThan(height(.accessibility2), standard * 1.4)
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

extension CodeFont {
    /// Uses the checkout's fonts, registered: the test bundle has no web build
    /// to take them from. Set `catalog` back to empty afterwards.
    static func useCheckoutCatalog(file: StaticString = #filePath) throws {
        let folder = URL(fileURLWithPath: "\(file)")
            .deletingLastPathComponent()
            .appendingPathComponent("../../../web/public/fonts")
            .standardizedFileURL
        let fonts = load(try Data(contentsOf: folder.appendingPathComponent("catalog.json")))
        let urls = fonts.flatMap { $0.files.map { folder.appendingPathComponent($0.file) } }
        XCTAssertFalse(urls.isEmpty)
        // A file another test registered reports an error, and stays registered.
        CTFontManagerRegisterFontURLs(urls as CFArray, .process, false, nil)
        catalog = fonts
    }
}
