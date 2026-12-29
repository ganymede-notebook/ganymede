import SwiftUI

/// The interface's text size (#1451, `CodeFontSetting.interfaceSize`): the
/// size of body text, which every other text and symbol scales with. The Mac
/// window's sidebar, Variables inspector and tab strip follow it. Unset, views
/// keep their own fonts.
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

    /// A control size for this text, as `AgentFonts` steps it.
    func controlSize(_ base: ControlSize) -> ControlSize {
        AgentFonts.controlSize(base, scale: scale)
    }

    /// How far a variable's row is indented for each level. It stops growing
    /// at 18 points: deep rows have no room for more.
    var depthIndent: CGFloat { capped(at: 18).length(12) }

    /// A row of views: an `HStack`, or while a size is set one that wraps what
    /// doesn't fit. One `AnyLayout` for both, so its views keep their state.
    func rowLayout(spacing: CGFloat) -> AnyLayout {
        size == nil
            ? AnyLayout(HStackLayout(spacing: spacing))
            : AnyLayout(InterfaceWrapLayout(spacing: spacing))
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

/// A text that is a list row by itself, wrapping while a size is set, or at
/// any size with `wraps`. A sidebar's list gives such a row its own font and
/// one line, over the row's environment, so both are set on the text inside a
/// stack. A `style` other than body text is drawn at any size.
struct InterfaceRowText: View {
    let text: String
    var style: Font.TextStyle
    var wraps: Bool
    @Environment(\.interfaceFonts) private var fonts

    init(_ text: String, style: Font.TextStyle = .body, wraps: Bool = false) {
        self.text = text
        self.style = style
        self.wraps = wraps
    }

    var body: some View {
        HStack {
            Text(text)
                .transformEnvironment(\.font) { [fonts, style] font in
                    if fonts.size != nil || style != .body { font = fonts.font(style) }
                }
                .transformEnvironment(\.lineLimit) { [fonts, wraps] limit in
                    if wraps || fonts.size != nil { limit = nil }
                }
                .fixedSize(horizontal: false, vertical: wraps)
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

/// One view indented by `indent`, or by less where that would leave it under
/// `room` points of the width.
struct InterfaceIndentLayout: Layout {
    var indent: CGFloat
    var room: CGFloat

    private func inset(_ width: CGFloat?) -> CGFloat {
        guard let width else { return indent }
        return min(indent, max(0, width - room))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let inset = self.inset(proposal.width)
        let size = subviews.first?.sizeThatFits(
            ProposedViewSize(width: proposal.width.map { max(0, $0 - inset) }, height: proposal.height)
        ) ?? .zero
        return CGSize(width: size.width + inset, height: size.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let inset = self.inset(bounds.width)
        subviews.first?.place(
            at: CGPoint(x: bounds.minX + inset, y: bounds.minY),
            proposal: ProposedViewSize(width: max(0, bounds.width - inset), height: bounds.height)
        )
    }
}

/// Views in a row, starting another for what doesn't fit the width, each
/// centered in its row. One marked `interfaceFills` also takes the room its
/// row has left.
struct InterfaceWrapLayout: Layout {
    var spacing: CGFloat
    var lineSpacing: CGFloat = 4

    struct Fill {
        /// The width it needs in a row; nil for the width of its content.
        var minimum: CGFloat?
    }

    struct FillKey: LayoutValueKey {
        static let defaultValue: Fill? = nil
    }

    private struct Row {
        var items: [(index: Int, width: CGFloat)] = []
        var width: CGFloat = 0
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let available = proposal.width ?? .infinity
        let rows = self.rows(of: subviews, width: available)
        let fills = subviews.contains { $0[FillKey.self] != nil }
        let width = fills && available.isFinite ? available : rows.map(\.width).max() ?? 0
        let heights = rows.map { height(of: $0, in: subviews) }
        let gaps = lineSpacing * CGFloat(max(0, rows.count - 1))
        return CGSize(width: width, height: heights.reduce(0, +) + gaps)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in rows(of: subviews, width: bounds.width) {
            let height = self.height(of: row, in: subviews)
            var x = bounds.minX
            for item in row.items {
                subviews[item.index].place(
                    at: CGPoint(x: x, y: y + height / 2),
                    anchor: .leading,
                    proposal: ProposedViewSize(width: item.width, height: nil)
                )
                x += item.width + spacing
            }
            y += height + lineSpacing
        }
    }

    /// The rows for `width`, with what is left of each shared by those that
    /// fill. A view wider than the whole row gets the row's width.
    private func rows(of subviews: Subviews, width: CGFloat) -> [Row] {
        var rows: [Row] = []
        var row = Row()
        for index in subviews.indices {
            let wanted = subviews[index][FillKey.self]?.minimum ?? subviews[index].sizeThatFits(.unspecified).width
            let needed = min(wanted, width)
            if !row.items.isEmpty, row.width + spacing + needed > width {
                rows.append(row)
                row = Row()
            }
            row.width += (row.items.isEmpty ? 0 : spacing) + needed
            row.items.append((index, needed))
        }
        if !row.items.isEmpty { rows.append(row) }
        guard width.isFinite else { return rows }
        return rows.map { row in
            var row = row
            let filling = row.items.indices.filter { subviews[row.items[$0].index][FillKey.self] != nil }
            let spare = max(0, width - row.width)
            for position in filling {
                row.items[position].width += spare / CGFloat(filling.count)
            }
            return row
        }
    }

    private func height(of row: Row, in subviews: Subviews) -> CGFloat {
        row.items.map { item in
            subviews[item.index].sizeThatFits(ProposedViewSize(width: item.width, height: nil)).height
        }.max() ?? 0
    }
}

extension View {
    /// Takes the room left in its row of an `InterfaceWrapLayout`, needing
    /// `minimum` points of it, or its content's width. Nothing elsewhere.
    func interfaceFills(minimum: CGFloat? = nil) -> some View {
        layoutValue(key: InterfaceWrapLayout.FillKey.self, value: InterfaceWrapLayout.Fill(minimum: minimum))
    }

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
