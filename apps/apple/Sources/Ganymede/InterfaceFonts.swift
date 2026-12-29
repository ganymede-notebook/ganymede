import SwiftUI

/// The interface's text size (#1451, `CodeFontSetting.interfaceSize`): the
/// size of body text, which every other text and symbol scales with. The Mac
/// window's sidebar follows it. Unset, views keep the system's own fonts.
struct InterfaceFonts: Equatable {
    /// Points for body text; nil keeps the system's own fonts.
    var size: Double?

    /// The standard body size: what a size is measured against, and where the
    /// Settings stepper starts from.
    static var defaultSize: Double { AgentFonts.standardPoints(.body) }

    /// How far text is from its standard size; 1 when unset.
    var scale: Double { size.map { $0 / Self.defaultSize } ?? 1 }

    /// A text style's size in points: its standard size, scaled.
    func points(_ style: Font.TextStyle) -> Double {
        AgentFonts.standardPoints(style) * scale
    }

    /// A text style's font. Give `weight` here, as with `AgentFonts`.
    func font(_ style: Font.TextStyle, design: Font.Design = .default, weight: Font.Weight? = nil) -> Font {
        let font: Font
        var weight = weight
        if size == nil {
            font = design == .default ? Self.systemFont(style) : .system(style, design: design)
        } else {
            font = .system(size: points(style), design: design)
            // A sized font has no weight of its own.
            if weight == nil, style == .headline { weight = AgentFonts.headlineWeight }
        }
        guard let weight else { return font }
        return font.weight(weight)
    }

    /// A fixed frame, spacing or padding, scaled with the text and rounded to
    /// half points; as given when unset.
    func length(_ value: CGFloat) -> CGFloat {
        guard size != nil else { return value }
        return (value * CGFloat(scale) * 2).rounded() / 2
    }

    /// These fonts, no larger than `points` of body text, for what has no
    /// room to grow further.
    func capped(at points: Double) -> InterfaceFonts {
        InterfaceFonts(size: size.map { min($0, points) })
    }

    /// The sidebar rows' size for this text, which sets their height and
    /// icons; nil keeps the one chosen in System Settings.
    var rowSize: SidebarRowSize? {
        guard let size else { return nil }
        if size < 12 { return .small }
        return size < 15 ? .medium : .large
    }

    private static func systemFont(_ style: Font.TextStyle) -> Font {
        switch style {
        case .largeTitle: .largeTitle
        case .title: .title
        case .title2: .title2
        case .title3: .title3
        case .headline: .headline
        case .subheadline: .subheadline
        case .callout: .callout
        case .footnote: .footnote
        case .caption: .caption
        case .caption2: .caption2
        default: .body
        }
    }
}

extension InterfaceFonts {
    init(setting: CodeFontSetting) {
        self.init(size: setting.interfaceSize)
    }
}

extension EnvironmentValues {
    /// The interface's fonts. Unset unless a view follows the setting
    /// (`followingInterfaceSize`), so views shared with iPad and iPhone keep
    /// their fonts there.
    @Entry var interfaceFonts = InterfaceFonts()
}

/// A `Label` whose symbol takes the interface's size too, on one line while a
/// size is set. A sidebar's own `Label` keeps a fixed column for its symbol,
/// which runs into the title from about 24 points, so a size draws the two in
/// a plain row.
struct InterfaceLabel: View {
    let title: String
    let systemImage: String
    @Environment(\.interfaceFonts) private var fonts
    @Environment(\.backgroundProminence) private var prominence
    #if os(macOS)
    @Environment(\.appearsActive) private var appearsActive
    #endif

    var body: some View {
        if fonts.size == nil {
            Label(title, systemImage: systemImage)
        } else {
            HStack(spacing: fonts.length(5)) {
                Image(systemName: systemImage)
                    .interfaceText()
                    .foregroundStyle(symbolStyle)
                    .accessibilityHidden(true)
                Text(title)
                    .interfaceRow()
            }
            .accessibilityElement(children: .combine)
        }
    }

    /// As a sidebar's `Label` colors its symbol: the text's color on a
    /// selected row, whose fill is the accent too, and gray in a window that
    /// isn't active.
    private var symbolStyle: AnyShapeStyle {
        if prominence == .increased { return AnyShapeStyle(.primary) }
        #if os(macOS)
        if !appearsActive { return AnyShapeStyle(.tertiary) }
        #endif
        return AnyShapeStyle(.tint)
    }
}

/// A text that is a list row by itself, wrapping while a size is set. A
/// sidebar's list gives such a row its own font and one line, over the row's
/// environment, so the size is set on the text inside a stack.
struct InterfaceRowText: View {
    let text: String
    @Environment(\.interfaceFonts) private var fonts

    init(_ text: String) { self.text = text }

    var body: some View {
        HStack {
            Text(text)
                .interfaceText()
                .transformEnvironment(\.lineLimit) { [fonts] in if fonts.size != nil { $0 = nil } }
        }
    }
}

/// A list row's symbol and title, with what `trailing` adds at its end. While
/// a size is set, that shows whole or, when it would cut the title shorter
/// than `titleRoom`, not at all.
struct InterfaceTitleRow<Trailing: View>: View {
    let title: String
    let systemImage: String
    /// The title's lines while no size is set; nil for as many as its place
    /// gives it.
    var lineLimit: Int?
    @ViewBuilder let trailing: Trailing
    @Environment(\.interfaceFonts) private var fonts

    /// The symbol's and title's least width beside `trailing`, in points at
    /// the standard size.
    private static var titleRoom: CGFloat { 80 }

    var body: some View {
        if fonts.size == nil {
            HStack {
                label
                Spacer()
                trailing
            }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack {
                    label
                    Spacer()
                    HStack { trailing }.fixedSize()
                }
                HStack {
                    label.frame(
                        minWidth: 0, idealWidth: fonts.length(Self.titleRoom), maxWidth: .infinity, alignment: .leading)
                    HStack { trailing }.fixedSize()
                }
                label.frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private var label: some View {
        InterfaceLabel(title: title, systemImage: systemImage)
            .transformEnvironment(\.lineLimit) { [lineLimit] in if let lineLimit { $0 = lineLimit } }
    }
}

extension View {
    /// The interface's font for `style`. Nothing while no size is set: the
    /// view keeps the font it inherits.
    func interfaceText(_ style: Font.TextStyle = .body, weight: Font.Weight? = nil) -> some View {
        modifier(InterfaceText(style: style, weight: weight, singleLine: false))
    }

    /// A list row's text, on one line while a size is set.
    func interfaceRow() -> some View {
        modifier(InterfaceText(style: .body, weight: nil, singleLine: true))
    }

    /// A caption at a row's end, on one line while a size is set.
    func interfaceCaption() -> some View {
        modifier(InterfaceText(style: .caption, weight: nil, singleLine: true))
    }

    /// A list section's header.
    func interfaceHeader() -> some View {
        modifier(InterfaceText(style: .subheadline, weight: .semibold, singleLine: true))
    }

    /// Larger controls for larger text, for what AppKit draws.
    func interfaceControlSize() -> some View {
        modifier(InterfaceControlSize())
    }

    /// Gives this view and those in it the setting's size, and keeps
    /// `fonts` at it while the view shows.
    func followingInterfaceSize(_ fonts: Binding<InterfaceFonts>) -> some View {
        modifier(FollowingInterfaceSize(fonts: fonts))
    }
}

private struct InterfaceText: ViewModifier {
    let style: Font.TextStyle
    let weight: Font.Weight?
    let singleLine: Bool
    @Environment(\.interfaceFonts) private var fonts

    // `transformEnvironment` rather than a branch, so setting a size doesn't
    // remake the view and lose its state.
    func body(content: Content) -> some View {
        let fonts = self.fonts
        return content
            .transformEnvironment(\.font) { font in
                if fonts.size != nil { font = fonts.font(style, weight: weight) }
            }
            .transformEnvironment(\.lineLimit) { limit in
                if singleLine, fonts.size != nil { limit = 1 }
            }
    }
}

private struct InterfaceControlSize: ViewModifier {
    @Environment(\.interfaceFonts) private var fonts

    func body(content: Content) -> some View {
        let fonts = self.fonts
        return content.transformEnvironment(\.controlSize) { size in
            if fonts.size != nil { size = AgentFonts.controlSize(size, scale: fonts.scale) }
        }
    }
}

private struct FollowingInterfaceSize: ViewModifier {
    @Binding var fonts: InterfaceFonts

    func body(content: Content) -> some View {
        let rowSize = fonts.rowSize
        return content
            .interfaceText()
            .transformEnvironment(\.sidebarRowSize) { size in
                if let rowSize { size = rowSize }
            }
            .environment(\.interfaceFonts, fonts)
            .onReceive(NotificationCenter.default.publisher(for: .codeFontChanged)) { _ in
                let current = InterfaceFonts(setting: CodeFont.setting)
                if current != fonts { fonts = current }
            }
    }
}
