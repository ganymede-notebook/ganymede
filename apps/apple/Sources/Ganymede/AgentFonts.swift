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
    func buttonPoints(_ style: Font.TextStyle = .subheadline) -> Double? {
        size == nil ? nil : min(points(style), Self.maxButtonPoints)
    }

    /// The largest button text, in points: the longest title still fits a
    /// card in the Mac's narrowest inspector (`InspectorController.minWidth`).
    static let maxButtonPoints = 15.0

    /// The style's point size at the platform's standard text size.
    private static func standardPoints(_ style: Font.TextStyle) -> Double {
        let platformStyle: PlatformFont.TextStyle
        switch style {
        case .largeTitle: platformStyle = .largeTitle
        case .title: platformStyle = .title1
        case .title2: platformStyle = .title2
        case .title3: platformStyle = .title3
        case .headline: platformStyle = .headline
        case .subheadline: platformStyle = .subheadline
        case .callout: platformStyle = .callout
        case .footnote: platformStyle = .footnote
        case .caption: platformStyle = .caption1
        case .caption2: platformStyle = .caption2
        default: platformStyle = .body
        }
        #if os(macOS)
        return Double(NSFont.preferredFont(forTextStyle: platformStyle).pointSize)
        #else
        // `.large` is the standard Dynamic Type size.
        let standard = UITraitCollection(preferredContentSizeCategory: .large)
        return Double(UIFont.preferredFont(forTextStyle: platformStyle, compatibleWith: standard).pointSize)
        #endif
    }
}

extension EnvironmentValues {
    /// The agent panel's fonts, set by `AgentInspectorView`.
    @Entry var agentFonts = AgentFonts()
}
