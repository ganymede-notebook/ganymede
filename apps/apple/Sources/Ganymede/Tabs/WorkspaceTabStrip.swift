#if os(macOS)
import AppKit
import SwiftUI

/// Dynamic colors for the Mac custom tab strip (#844 Step 6, #903, #905, #856),
/// reading every role from the active `CatalogTheme` in both dark and light appearances.
struct TabStripPalette {
    let colorScheme: ColorScheme
    var theme: CatalogTheme = AppTheme.currentThemeSnapshot

    var isDark: Bool { colorScheme == .dark }
    private var variant: ThemeVariant { theme.variant(for: colorScheme) }

    var readyColor: Color { variant.color(.ready) }
    var accentFillColor: Color { variant.color(.accentFill) }
    var accentTextColor: Color { variant.color(.accentText) }

    var troughBackground: Color {
        variant.color(.tabTrough)
    }

    var separatorColor: Color {
        isDark ? Color.white.opacity(0.12) : Color.black.opacity(0.12)
    }

    var plusColor: Color {
        variant.color(.tabPlus)
    }

    func activeSurface(for kind: WorkspaceTabKind) -> Color {
        switch kind {
        case .notebook, .editor, .reference:
            return variant.color(.windowBackground)
        case .machine:
            return variant.color(.tabMachineSurface)
        case .terminal:
            return variant.color(.tabTerminalSurface)
        }
    }

    func topEdgeColor(for tone: WorkspaceTabTone) -> Color {
        switch tone {
        case .orange:
            return variant.color(.accentFill).opacity(isDark ? 0.55 : 0.65)
        case .blue:
            return variant.color(.ready).opacity(0.58)
        case .neutral:
            return isDark ? Color.white.opacity(0.35) : Color.primary.opacity(0.28)
        }
    }

    func activeText(for kind: WorkspaceTabKind) -> Color {
        switch kind {
        case .notebook, .editor, .reference:
            return variant.color(.titleText)
        case .machine:
            return variant.color(.tabMachineText)
        case .terminal:
            return variant.color(.tabTerminalText)
        }
    }

    var inactiveNotebookText: Color {
        variant.color(.tabInactiveText)
    }

    var inactiveMachineText: Color {
        variant.color(.tabMachineInactiveText)
    }

    var machineCapsuleBorder: Color {
        variant.color(.tabMachineBorder)
    }

    var terminalChipBackground: Color {
        variant.color(.tabTerminalChipBg)
    }

    var terminalChipText: Color {
        variant.color(.tabTerminalChipText)
    }

    var terminalPromptInChip: Color {
        variant.color(.tabTerminalPrompt)
    }

    func terminalPrompt(selected: Bool) -> Color {
        if selected && !isDark { return variant.color(.ready) }
        return terminalPromptInChip
    }

    var machineHeaderSecondaryText: Color {
        variant.color(.tabMachineSecondaryText)
    }

    var machineCardFill: Color {
        variant.color(.ready).opacity(isDark ? 0.08 : 0.09)
    }

    var machineCardBorder: Color {
        variant.color(.ready).opacity(isDark ? 0.22 : 0.25)
    }

    func badgeColor(_ badge: TabLanguageBadge, selected: Bool) -> Color {
        let base: Color = switch badge.palette {
        case .typescript, .sql:
            Color(red: 0x31 / 255, green: 0x78 / 255, blue: 0xc6 / 255)
        case .python:
            Color(red: 0x35 / 255, green: 0x72 / 255, blue: 0xa5 / 255)
        case .javascript:
            Color(red: 0x9e / 255, green: 0x7b / 255, blue: 0x00 / 255)
        case .neutral:
            Color(red: 0x5a / 255, green: 0x61 / 255, blue: 0x77 / 255)
        }
        return base.opacity(selected ? 1.0 : (isDark ? 0.58 : 0.78))
    }
}

/// What the `+` menu in the tab strip offers.
struct TabNewMenuItems {
    let machines: [PlaceEntry]
    let onNewNotebook: () -> Void
    let onNewConsole: () -> Void
    let onNewTerminal: () -> Void
    let onOpenMachine: (PlaceEntry) -> Void
}

private struct TabChipFramesPreferenceKey: PreferenceKey {
    static let defaultValue: [UUID: CGRect] = [:]
    static func reduce(value: inout [UUID: CGRect], nextValue: () -> [UUID: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}

/// Custom Mac tab strip (#844 Step 6, #903, #905): renders the taller,
/// flat-bottomed, page-joined active tab with its 1.5pt colored top edge
/// alongside distinct silhouettes for inactive notebooks, outlined machine
/// capsules, and dark mono terminal chips; supports in-strip drag-reorder,
/// drag-out to detach into a new window, cross-window docking, and native
/// window dragging across empty trough space. Its text, symbols and lengths
/// follow the interface's text size (#1451).
struct WorkspaceTabStrip: View {
    let tabs: [WorkspaceTabDescriptor]
    let selectedID: UUID?
    let newMenu: TabNewMenuItems
    var controller: WorkspaceTabController? = nil
    let onSelect: (UUID) -> Void
    let onClose: (UUID) -> Void
    let onCloseOthers: (UUID) -> Void
    var onMoveToNewWindow: ((UUID) -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.appTheme) private var appTheme
    @State private var stripSize: CGSize = .zero
    @State private var anchorBox = StripAnchorBox()
    @State private var fonts = InterfaceFonts(setting: CodeFont.setting)

    private var dragCoordinator: TabDragCoordinator { TabDragCoordinator.shared }
    private var palette: TabStripPalette { TabStripPalette(colorScheme: colorScheme, theme: appTheme) }

    var body: some View {
        let localDropX = resolvedLocalDropIndicatorX()
        let isDockHighlighted = anchorBox.view?.window.map {
            dragCoordinator.isTargetHighlight(windowNumber: $0.windowNumber)
        } ?? false
        let metrics = stripMetrics(width: stripSize.width)

        GeometryReader { geo in
            let metrics = stripMetrics(width: geo.size.width)
            let layout = TabStripLayout.compute(
                tabs: tabs,
                selectedID: selectedID,
                containerWidth: geo.size.width,
                metrics: metrics,
                textWidth: { Self.measureTitle($0, isSelected: $1, isMonospace: $2, metrics: metrics) }
            )
            HStack(alignment: .bottom, spacing: metrics.tabSpacing) {
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(alignment: .bottom, spacing: metrics.tabSpacing) {
                            ForEach(Array(tabs.enumerated()), id: \.element.id) { index, tab in
                                let width = layout.item(for: tab.id)?.width
                                TabChipView(
                                    tab: tab,
                                    isSelected: tab.id == selectedID,
                                    canClose: tabs.count > 1 && tab.isCloseable,
                                    canMoveToNewWindow: tabs.count > 1 && onMoveToNewWindow != nil,
                                    isDragging: dragCoordinator.isDragging(tabID: tab.id),
                                    allocatedWidth: width,
                                    palette: palette,
                                    metrics: metrics,
                                    onSelect: { onSelect(tab.id) },
                                    onClose: { onClose(tab.id) },
                                    onCloseOthers: { onCloseOthers(tab.id) },
                                    onMoveToNewWindow: { onMoveToNewWindow?(tab.id) },
                                    onDragChanged: { handleDragChanged(tab: tab) },
                                    onDragEnded: { handleDragEnded() },
                                    shortcut: TabShortcutResolver.label(index: index, tabCount: tabs.count)
                                )
                                .background(
                                    GeometryReader { chipGeo in
                                        Color.clear.preference(
                                            key: TabChipFramesPreferenceKey.self,
                                            value: [tab.id: chipGeo.frame(in: .named("TabStripSpace"))]
                                        )
                                    }
                                )
                                .id(tab.id)

                                if layout.separatorAfterIndex == index {
                                    Rectangle()
                                        .fill(palette.separatorColor)
                                        .frame(
                                            width: metrics.separatorWidth,
                                            height: metrics.length(18)
                                        )
                                        .padding(.horizontal, metrics.separatorHorizontalMargin)
                                        .padding(.bottom, metrics.length(11))
                                        .accessibilityHidden(true)
                                }
                            }
                        }
                        .frame(height: metrics.stripHeight, alignment: .bottom)
                    }
                    .frame(width: layout.scrollAreaWidth, height: metrics.stripHeight)
                    .onChange(of: selectedID) { _, id in
                        guard let id else { return }
                        withAnimation(.easeOut(duration: 0.15)) {
                            proxy.scrollTo(id, anchor: .center)
                        }
                    }
                    // Resized tabs can leave the selected one out of sight.
                    .onChange(of: metrics) { _, _ in
                        guard let selectedID else { return }
                        DispatchQueue.main.async { proxy.scrollTo(selectedID, anchor: .center) }
                    }
                }

                plusButton(metrics)

                // Empty trailing trough space acts as a native window drag region (#905).
                WindowDragArea()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .padding(.leading, metrics.leadingPadding)
            .padding(.trailing, metrics.trailingPadding)
            .frame(width: geo.size.width, height: metrics.stripHeight, alignment: .bottomLeading)
            .onChange(of: geo.size, initial: true) { _, newSize in
                stripSize = newSize
            }
        }
        .coordinateSpace(name: "TabStripSpace")
        .frame(height: metrics.stripHeight)
        .background(
            ZStack {
                palette.troughBackground
                StripAnchorRepresentable(box: anchorBox, tabs: tabs, leadingPadding: metrics.leadingPadding) { window in
                    registerStrip(in: window)
                }
            }
        )
        .overlay(alignment: .leading) {
            if let x = localDropX {
                TabDropIndicator(color: palette.accentFillColor, metrics: metrics)
                    .offset(x: max(2, min(x - 1.25, max(2, stripSize.width - 4.5))))
                    .allowsHitTesting(false)
            }
        }
        .overlay {
            if isDockHighlighted {
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(palette.accentFillColor.opacity(0.7), lineWidth: 1.5)
                    .padding(2)
                    .allowsHitTesting(false)
            }
        }
        .onPreferenceChange(TabChipFramesPreferenceKey.self) { frames in
            anchorBox.latestTabFrames = frames
        }
        .onDisappear {
            if let num = anchorBox.registeredWindowNumber {
                dragCoordinator.unregisterStrip(windowNumber: num)
                anchorBox.registeredWindowNumber = nil
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isTabBar)
        .accessibilityLabel("Open tabs")
        .accessibilityIdentifier("workspace-tab-strip")
        .followingInterfaceSize($fonts)
    }

    private func stripMetrics(width: CGFloat) -> TabStripLayout.Metrics {
        TabStripLayout.Metrics(scale: CGFloat(fonts.scale), containerWidth: width)
    }

    private func registerStrip(in window: NSWindow) {
        guard let controller else { return }
        let box = anchorBox
        if let old = box.registeredWindowNumber, old != window.windowNumber {
            dragCoordinator.unregisterStrip(windowNumber: old)
        }
        box.registeredWindowNumber = window.windowNumber
        dragCoordinator.registerStrip(window: window, controller: controller) {
            guard let anchor = box.view, let win = anchor.window else { return nil }
            let stripRectInWindow = anchor.convert(anchor.bounds, to: nil)
            let stripScreenRect = win.convertToScreen(stripRectInWindow)
            let slots: [TabDragGeometry.TabSlot] = box.latestTabs.compactMap { tab in
                guard let localRect = box.latestTabFrames[tab.id] else { return nil }
                let inWindow = anchor.convert(localRect, to: nil)
                let inScreen = win.convertToScreen(inWindow)
                return TabDragGeometry.TabSlot(id: tab.id, frame: inScreen)
            }
            return TabDragGeometry.TargetStrip(
                windowID: win.windowNumber,
                stripFrame: stripScreenRect,
                tabFrames: slots,
                leadingPadding: box.latestLeadingPadding
            )
        }
    }

    private func handleDragChanged(tab: WorkspaceTabDescriptor) {
        guard let controller, let window = anchorBox.view?.window else { return }
        if dragCoordinator.activeDrag == nil {
            dragCoordinator.beginDrag(
                tabID: tab.id,
                descriptor: tab,
                in: window,
                controller: controller
            )
        }
        dragCoordinator.updateDrag(screenPoint: NSEvent.mouseLocation)
    }

    private func handleDragEnded() {
        dragCoordinator.endDrag(screenPoint: NSEvent.mouseLocation)
    }

    private func resolvedLocalDropIndicatorX() -> CGFloat? {
        guard let anchor = anchorBox.view,
              let window = anchor.window,
              dragCoordinator.targetWindowID == window.windowNumber,
              let screenX = dragCoordinator.indicatorScreenX
        else { return nil }
        let windowPoint = window.convertPoint(fromScreen: NSPoint(x: screenX, y: window.frame.midY))
        let localPoint = anchor.convert(windowPoint, from: nil)
        return localPoint.x
    }

    @ViewBuilder
    private func plusButton(_ metrics: TabStripLayout.Metrics) -> some View {
        let menu = Menu {
            Button("New Notebook Tab", action: newMenu.onNewNotebook)
            Button("New DuckDB Console", action: newMenu.onNewConsole)
            Button("New Terminal Tab", action: newMenu.onNewTerminal)
            if !newMenu.machines.isEmpty {
                Divider()
                ForEach(newMenu.machines) { entry in
                    Button("Open \(entry.title)") { newMenu.onOpenMachine(entry) }
                }
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: metrics.plusSymbolSize, weight: .medium))
                .foregroundStyle(palette.plusColor)
                .frame(width: metrics.newTabButtonSize, height: metrics.newTabButtonSize)
                .contentShape(Circle())
        }
        Group {
            // A borderless menu draws its label at its own size; a plain
            // button keeps the label's (#1451).
            if metrics.scale == 1 {
                menu.menuStyle(.borderlessButton)
            } else {
                menu.menuStyle(.button).buttonStyle(.plain)
            }
        }
        .menuIndicator(.hidden)
        .fixedSize()
        .padding(.bottom, metrics.length(6))
        .help(MacTooltip.newTab.help(user: UserMenuKeyStore.shared.keys))
        .accessibilityLabel("New tab")
        .accessibilityIdentifier("workspace-tab-new")
    }

    /// Measures title width using the actual AppKit system / mono fonts.
    static func measureTitle(
        _ title: String, isSelected: Bool, isMonospace: Bool, metrics: TabStripLayout.Metrics
    ) -> CGFloat {
        // A selected terminal's title is measured at the other tabs' size, a
        // little larger than it is drawn.
        let size = metrics.titleSize(isSelected: isSelected, isMonospace: isMonospace && !isSelected)
        let weight: NSFont.Weight = isSelected ? .semibold : .regular
        let font: NSFont = isMonospace
            ? NSFont.monospacedSystemFont(ofSize: size, weight: weight)
            : NSFont.systemFont(ofSize: size, weight: weight)
        let width = (title as NSString).size(withAttributes: [.font: font]).width
        return ceil(width)
    }
}

/// The line where a dragged tab would drop.
struct TabDropIndicator: View {
    let color: Color
    let metrics: TabStripLayout.Metrics

    var body: some View {
        Capsule()
            .fill(color)
            .frame(width: 2.5, height: metrics.stripHeight - metrics.length(10))
    }
}

/// Non-observed reference container for the tab strip's flipped AppKit anchor
/// view, registered window number, and latest chip frames so `updateNSView` and
/// preference updates never mutate SwiftUI `@State` during view updates (#905).
@MainActor
private final class StripAnchorBox {
    weak var view: StripAnchorNSView?
    var registeredWindowNumber: Int?
    var latestTabs: [WorkspaceTabDescriptor] = []
    var latestTabFrames: [UUID: CGRect] = [:]
    var latestLeadingPadding = TabStripLayout.leadingPadding
}

/// Flipped `NSView` matching SwiftUI's top-left coordinate system so strip and
/// tab rects convert accurately to AppKit screen coordinates and empty trough
/// areas support native window dragging (#905).
private final class StripAnchorNSView: NSView {
    var onWindow: ((NSWindow) -> Void)?

    override var isFlipped: Bool { true }
    override var mouseDownCanMoveWindow: Bool { true }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let window { onWindow?(window) }
    }

    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }
}

private struct StripAnchorRepresentable: NSViewRepresentable {
    let box: StripAnchorBox
    let tabs: [WorkspaceTabDescriptor]
    let leadingPadding: CGFloat
    let onWindow: (NSWindow) -> Void

    func makeNSView(context: Context) -> StripAnchorNSView {
        let view = StripAnchorNSView()
        view.onWindow = onWindow
        box.view = view
        box.latestTabs = tabs
        box.latestLeadingPadding = leadingPadding
        return view
    }

    func updateNSView(_ view: StripAnchorNSView, context: Context) {
        view.onWindow = onWindow
        box.view = view
        box.latestTabs = tabs
        box.latestLeadingPadding = leadingPadding
        if let window = view.window, box.registeredWindowNumber != window.windowNumber {
            onWindow(window)
        }
    }
}

/// Transparent trailing trough spacer that lets users drag the window from the
/// unoccupied area to the right of the `+` button without interfering with tab
/// clicks, horizontal scroll, or tab drag-reorder/detach (#905).
private struct WindowDragArea: NSViewRepresentable {
    final class DragView: NSView {
        override var mouseDownCanMoveWindow: Bool { true }
        override func mouseDown(with event: NSEvent) {
            window?.performDrag(with: event)
        }
    }

    func makeNSView(context: Context) -> DragView {
        DragView()
    }

    func updateNSView(_ nsView: DragView, context: Context) {}
}

struct TabChipView: View {
    let tab: WorkspaceTabDescriptor
    let isSelected: Bool
    let canClose: Bool
    let canMoveToNewWindow: Bool
    let isDragging: Bool
    let allocatedWidth: CGFloat?
    let palette: TabStripPalette
    let metrics: TabStripLayout.Metrics
    let onSelect: () -> Void
    let onClose: () -> Void
    let onCloseOthers: () -> Void
    let onMoveToNewWindow: () -> Void
    let onDragChanged: () -> Void
    let onDragEnded: () -> Void
    /// The key that selects this tab, for its tooltip.
    var shortcut: String? = nil

    /// Given only by tests, which have no pointer.
    @State var hovering = false

    private var activeShape: UnevenRoundedRectangle {
        UnevenRoundedRectangle(
            topLeadingRadius: metrics.activeCornerRadius,
            bottomLeadingRadius: 0,
            bottomTrailingRadius: 0,
            topTrailingRadius: metrics.activeCornerRadius,
            style: .continuous
        )
    }

    private var chipHeight: CGFloat {
        if isSelected { return metrics.activeTabHeight }
        switch tab.kind {
        case .notebook, .editor, .reference: return metrics.inactiveNotebookHeight
        case .machine, .terminal: return metrics.inactiveCapsuleHeight
        }
    }

    private var sidePadding: CGFloat { metrics.length(isSelected ? 18 : 12) }

    private var bottomInset: CGFloat {
        if isSelected { return 0 }
        switch tab.kind {
        case .notebook, .editor, .reference: return metrics.length(4)
        case .machine, .terminal: return metrics.length(5)
        }
    }

    var body: some View {
        HStack(spacing: metrics.length(4)) {
            Button(action: onSelect) {
                HStack(spacing: metrics.length(isSelected ? 9 : 7)) {
                    leadingMark
                    Text(tab.title)
                        .font(titleFont)
                        .foregroundStyle(titleColor)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if !(canClose && hovering),
                       let kernelKind = tab.kernelKind,
                       let kernelLabel = tab.kernelLabel {
                        kernelMark(kind: kernelKind, label: kernelLabel)
                    }
                }
                // The button fills the chip up to the ×, so its tooltip
                // does too.
                .padding(.leading, sidePadding)
                .padding(.trailing, canClose && hovering ? 0 : sidePadding)
                .frame(maxHeight: .infinity)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            // Here and not on the chip, whose help would replace the ×'s.
            .help(UserMenuKeys.help(tab.toolTip, keys: shortcut))
            .accessibilityAddTraits(isSelected ? .isSelected : [])
            .accessibilityIdentifier("workspace-tab")

            if canClose && hovering {
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: metrics.closeSymbolSize, weight: .bold))
                        .foregroundStyle(titleColor.opacity(0.75))
                        .frame(width: metrics.length(14), height: metrics.length(14))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(MacTooltip.closeTab(active: isSelected).help(user: UserMenuKeyStore.shared.keys))
                .accessibilityLabel("Close \(tab.title)")
                .padding(.trailing, sidePadding)
            }
        }
        .frame(width: allocatedWidth, height: chipHeight, alignment: .leading)
        .background(tabBackground)
        .contentShape(Rectangle())
        .opacity(isDragging ? 0.45 : 1)
        .padding(.bottom, bottomInset)
        .gesture(
            DragGesture(
                minimumDistance: TabDragGeometry.activationDistance,
                coordinateSpace: .named("TabStripSpace")
            )
            .onChanged { _ in onDragChanged() }
            .onEnded { _ in onDragEnded() }
        )
        .onHover { hovering = $0 }
        .contextMenu {
            if canMoveToNewWindow {
                Button("Move Tab to New Window", action: onMoveToNewWindow)
                Divider()
            }
            if canClose {
                Button("Close Tab", action: onClose)
                Button("Close Other Tabs", action: onCloseOthers)
            }
        }
    }

    private var titleFont: Font {
        let isMonospace = tab.kind == .terminal
        return .system(
            size: metrics.titleSize(isSelected: isSelected, isMonospace: isMonospace),
            weight: isSelected ? .semibold : .regular,
            design: isMonospace ? .monospaced : .default)
    }

    private var titleColor: Color {
        if isSelected { return palette.activeText(for: tab.kind) }
        switch tab.kind {
        case .notebook, .editor, .reference: return palette.inactiveNotebookText
        case .machine: return palette.inactiveMachineText
        case .terminal: return palette.terminalChipText
        }
    }

    @ViewBuilder
    private var leadingMark: some View {
        switch tab.kind {
        case .notebook, .editor:
            if let badge = tab.badge {
                let side = metrics.length(isSelected ? 18 : 15)
                Text(badge.code)
                    .font(.system(size: metrics.badgeTextSize(isSelected: isSelected), weight: .bold))
                    .lineLimit(1)
                    .foregroundStyle(Color.white)
                    .frame(width: side, height: side)
                    .background(
                        RoundedRectangle(cornerRadius: metrics.length(isSelected ? 5 : 4), style: .continuous)
                            .fill(palette.badgeColor(badge, selected: isSelected))
                    )
                    .accessibilityHidden(true)
            }
        case .reference:
            Image(systemName: "books.vertical")
                .font(.system(size: metrics.referenceSymbolSize(isSelected: isSelected), weight: .medium))
                .foregroundStyle(
                    isSelected ? palette.activeText(for: .reference) : palette.inactiveNotebookText
                )
                .accessibilityHidden(true)
        case .machine:
            Image(systemName: tab.machineSymbol)
                .font(.system(size: metrics.machineSymbolSize, weight: .medium))
                .foregroundStyle(isSelected ? palette.activeText(for: .machine) : palette.inactiveMachineText)
                .accessibilityHidden(true)
        case .terminal:
            Text(">_")
                .font(.system(
                    size: metrics.promptSize(isSelected: isSelected), weight: .semibold, design: .monospaced))
                .fixedSize()
                .foregroundStyle(palette.terminalPrompt(selected: isSelected))
                .accessibilityHidden(true)
        }
    }

    @ViewBuilder
    private func kernelMark(kind: HeaderStatus.ChipKind, label: String) -> some View {
        Group {
            switch kind {
            case .working:
                ProgressView()
                    .controlSize(.mini)
                    // Drawn by AppKit, which has only its own sizes.
                    .scaleEffect(metrics.scale)
                    .frame(width: metrics.length(10), height: metrics.length(10))
            case .missing:
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: metrics.warningSymbolSize))
                    .foregroundStyle(Color.orange)
            case .idle:
                Circle()
                    .fill(palette.readyColor)
                    .frame(width: metrics.length(7), height: metrics.length(7))
            case .stopped:
                Circle()
                    .fill(Color.secondary.opacity(0.7))
                    .frame(width: metrics.length(7), height: metrics.length(7))
            }
        }
        .help(label)
        .accessibilityLabel(label)
    }

    @ViewBuilder
    private var tabBackground: some View {
        if isSelected {
            // Clip the full tab height + 1.5pt top accent together so the
            // top bar follows the 11pt corner radius without sticking out.
            ZStack(alignment: .top) {
                palette.activeSurface(for: tab.kind)
                Rectangle()
                    .fill(palette.topEdgeColor(for: tab.topEdgeTone))
                    .frame(height: metrics.topEdgeHeight)
            }
            .clipShape(activeShape)
        } else {
            switch tab.kind {
            case .notebook, .editor, .reference:
                RoundedRectangle(cornerRadius: metrics.inactiveNotebookCornerRadius, style: .continuous)
                    .fill(hovering ? Color.primary.opacity(0.06) : Color.clear)
            case .machine:
                Capsule()
                    .fill(hovering ? palette.readyColor.opacity(0.1) : Color.clear)
                    .overlay(Capsule().strokeBorder(palette.machineCapsuleBorder, lineWidth: 1))
            case .terminal:
                RoundedRectangle(cornerRadius: metrics.inactiveTerminalCornerRadius, style: .continuous)
                    .fill(palette.terminalChipBackground)
            }
        }
    }
}

/// Blue-tinted page header bridging an active machine tab into the page below
/// (`E-Tabs.png`: "same silhouette, blue edge and a blue-tinted page").
struct MachineSurfaceHeader: View {
    let name: String
    let reachable: Bool
    /// Told the status text's width, which the tests read.
    var onStatusWidth: (CGFloat) -> Void = { _ in }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.appTheme) private var appTheme
    @State private var fonts = InterfaceFonts(setting: CodeFont.setting)
    private var palette: TabStripPalette { TabStripPalette(colorScheme: colorScheme, theme: appTheme) }

    var body: some View {
        let scale = CGFloat(fonts.scale)
        let title = Text(name)
            .font(.system(size: 18 * scale, weight: .bold))
            .foregroundStyle(palette.activeText(for: .machine))
        let status = Text(reachable ? "connected machine" : "offline · reconnecting")
            .font(.system(size: 12 * scale))
            .foregroundStyle(palette.machineHeaderSecondaryText)
            .onGeometryChange(for: CGFloat.self, of: { $0.size.width }, action: { onStatusWidth($0) })
        HStack(spacing: fonts.length(10)) {
            // While a size is set, the status goes under a name that leaves it
            // no room. Unset, they lay out as they did.
            if fonts.size == nil {
                title
                status
            } else {
                InterfaceWrapLayout(spacing: fonts.length(10)) {
                    title
                    status
                }
                .lineLimit(1)
            }
            Spacer(minLength: 0)
            Circle()
                .fill(reachable ? palette.readyColor : Color.red)
                .frame(width: fonts.length(7), height: fonts.length(7))
                .accessibilityLabel(reachable ? "Machine connected" : "Machine offline")
        }
        .padding(.horizontal, fonts.length(24))
        .padding(.vertical, fonts.length(12))
        .followingInterfaceSize($fonts)
        .background(palette.activeSurface(for: .machine))
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.machineCardBorder)
                .frame(height: 0.5)
        }
    }
}

#Preview("Dark · 1280") {
    let tabs: [WorkspaceTabDescriptor] = [
        WorkspaceTabDescriptor(
            id: UUID(),
            kind: .notebook,
            title: "Fremont Bridge",
            toolTip: "2026-11-09-fremont-bridge.ipynb",
            badge: TabLanguageBadge(code: "TS", palette: .typescript),
            kernelKind: .idle,
            kernelLabel: "Kernel idle"
        ),
        WorkspaceTabDescriptor(
            id: UUID(),
            kind: .notebook,
            title: "DuckDB console",
            toolTip: "duckdb-console.ipynb",
            badge: TabLanguageBadge(code: "SQL", palette: .sql),
            kernelKind: .working,
            kernelLabel: "Kernel busy"
        ),
        .machine(id: UUID(), name: "m4mini"),
        .machine(id: UUID(), name: "workmbp"),
        .terminal(id: UUID(), title: "zsh"),
    ]
    WorkspaceTabStrip(
        tabs: tabs,
        selectedID: tabs.first?.id,
        newMenu: TabNewMenuItems(
            machines: [],
            onNewNotebook: {},
            onNewConsole: {},
            onNewTerminal: {},
            onOpenMachine: { _ in }
        ),
        onSelect: { _ in },
        onClose: { _ in },
        onCloseOthers: { _ in }
    )
    .frame(width: 1040)
    .preferredColorScheme(.dark)
}

#Preview("Light · 1728") {
    let tabs: [WorkspaceTabDescriptor] = [
        WorkspaceTabDescriptor(
            id: UUID(),
            kind: .notebook,
            title: "Fremont Bridge",
            toolTip: "2026-11-09-fremont-bridge.ipynb",
            badge: TabLanguageBadge(code: "TS", palette: .typescript),
            kernelKind: .idle,
            kernelLabel: "Kernel idle"
        ),
        .machine(id: UUID(), name: "m4mini"),
        .terminal(id: UUID(), title: "zsh"),
    ]
    WorkspaceTabStrip(
        tabs: tabs,
        selectedID: tabs[1].id,
        newMenu: TabNewMenuItems(
            machines: [],
            onNewNotebook: {},
            onNewConsole: {},
            onNewTerminal: {},
            onOpenMachine: { _ in }
        ),
        onSelect: { _ in },
        onClose: { _ in },
        onCloseOthers: { _ in }
    )
    .frame(width: 1488)
    .preferredColorScheme(.light)
}
#endif
