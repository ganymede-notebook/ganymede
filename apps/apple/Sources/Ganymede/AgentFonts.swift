import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// The agent panel's text size (#1445, `CodeFontSetting.agentSize`): the
/// size of reply text, which every other font in the panel scales with.
struct AgentFonts: Equatable {
    /// Points for callout text; nil keeps the system's own fonts, so iOS
    /// Dynamic Type still applies.
    var size: Double?

    /// The standard callout size: what a size is measured against.
    static var defaultSize: Double { standardPoints(.callout) }

    /// Where the Settings stepper starts from when no size is set: the size
    /// replies show at, so a first step changes them by one point.
    #if os(macOS)
    static var startingSize: Double { defaultSize }
    #else
    /// Follows the person's text size, or `traits` when given.
    static func startingSize(_ traits: UITraitCollection? = nil) -> Double {
        let points = UIFont.preferredFont(forTextStyle: .callout, compatibleWith: traits).pointSize
        return min(CodeFont.maxSize, max(CodeFont.minSize, Double(points).rounded()))
    }
    #endif

    /// How far the panel's text is from its standard size; 1 when unset.
    var scale: Double { size.map { $0 / Self.defaultSize } ?? 1 }

    /// A text style's size in points: its standard size, scaled.
    func points(_ style: Font.TextStyle) -> Double {
        Self.standardPoints(style) * scale
    }

    func font(_ style: Font.TextStyle, design: Font.Design = .default) -> Font {
        guard size != nil else { return .system(style, design: design) }
        let font = Font.system(size: points(style), design: design)
        guard style == .headline else { return font }
        // A sized font has no weight of its own.
        #if os(macOS)
        return font.weight(.bold)
        #else
        return font.weight(.semibold)
        #endif
    }

    /// A button's control size, which sets its padding and corners; its text
    /// grows with `buttonLabel`. One step up from 1.25 times the standard
    /// size, two from 1.6, no further than `large`.
    func controlSize(_ base: ControlSize) -> ControlSize {
        let ladder: [ControlSize] = [.mini, .small, .regular, .large]
        let steps = scale >= 1.6 ? 2 : scale >= 1.25 ? 1 : 0
        guard steps > 0, let index = ladder.firstIndex(of: base) else { return base }
        return ladder[min(index + steps, ladder.count - 1)]
    }

    /// A bordered button's label. The font goes on the text: AppKit ignores
    /// one on the button, but grows the bezel to fit its label.
    func buttonLabel(_ title: String, _ style: Font.TextStyle = .subheadline) -> Text {
        guard let points = buttonPoints(style) else { return Text(title) }
        return Text(title).font(.system(size: points))
    }

    /// A button label's size; nil when no size is set, for the control's own.
    /// The limit is never below the style's size at the person's text size
    /// (or `typeSize`), so with large system text it doesn't shrink a button
    /// that the chosen size wouldn't.
    func buttonPoints(_ style: Font.TextStyle = .subheadline, at typeSize: DynamicTypeSize? = nil) -> Double? {
        guard size != nil else { return nil }
        return min(points(style), max(Self.maxButtonPoints, Self.currentPoints(style, at: typeSize)))
    }

    /// The largest button text, in points, from a subheadline of 11 on the
    /// Mac and 15 on iPad and iPhone. On the Mac the longest title still fits
    /// a card in the narrowest inspector (`InspectorController.minWidth`);
    /// on iPad and iPhone a title that doesn't fit wraps.
    #if os(macOS)
    static let maxButtonPoints = 15.0
    #else
    static let maxButtonPoints = 24.0
    #endif

    /// The style's point size at the person's text size, or at `typeSize`
    /// when given; only iPad and iPhone have one.
    private static func currentPoints(_ style: Font.TextStyle, at typeSize: DynamicTypeSize? = nil) -> Double {
        #if os(macOS)
        return standardPoints(style)
        #else
        let traits = typeSize.map {
            UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory($0))
        }
        return Double(UIFont.preferredFont(forTextStyle: platformStyle(style), compatibleWith: traits).pointSize)
        #endif
    }

    /// The style's point size at the platform's standard text size.
    private static func standardPoints(_ style: Font.TextStyle) -> Double {
        #if os(macOS)
        return Double(NSFont.preferredFont(forTextStyle: platformStyle(style)).pointSize)
        #else
        // `.large` is the standard Dynamic Type size.
        let standard = UITraitCollection(preferredContentSizeCategory: .large)
        return Double(UIFont.preferredFont(forTextStyle: platformStyle(style), compatibleWith: standard).pointSize)
        #endif
    }

    private static func platformStyle(_ style: Font.TextStyle) -> PlatformFont.TextStyle {
        switch style {
        case .largeTitle: .largeTitle
        case .title: .title1
        case .title2: .title2
        case .title3: .title3
        case .headline: .headline
        case .subheadline: .subheadline
        case .callout: .callout
        case .footnote: .footnote
        case .caption: .caption1
        case .caption2: .caption2
        default: .body
        }
    }
}

extension EnvironmentValues {
    /// The agent panel's fonts, set by `AgentInspectorView`.
    @Entry var agentFonts = AgentFonts()
}
