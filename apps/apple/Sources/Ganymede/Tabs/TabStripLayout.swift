import CoreGraphics
import Foundation

/// Pure geometry and truncation rules for the custom Mac tab strip (#903),
/// matching `docs/design/mac-visual-redesign/boards/E-Tabs.png` and
/// `E-Mac.png` and testable at real window widths (1280 and 1728 wide).
///
/// The constants are the strip at its standard text size. The Mac strip reads
/// them through `Metrics`, which scales them with the interface's text size
/// (#1451); the iPad's strip reads them as they are.
enum TabStripLayout {
    static let stripHeight: CGFloat = 46
    static let activeTabHeight: CGFloat = 40
    static let inactiveNotebookHeight: CGFloat = 32
    static let inactiveCapsuleHeight: CGFloat = 30
    static let tabSpacing: CGFloat = 4
    static let leadingPadding: CGFloat = 12
    static let trailingPadding: CGFloat = 14
    static let newTabButtonSize: CGFloat = 30
    static let separatorWidth: CGFloat = 1
    static let separatorHorizontalMargin: CGFloat = 6

    static let activeCornerRadius: CGFloat = 11
    static let inactiveNotebookCornerRadius: CGFloat = 9
    static let inactiveTerminalCornerRadius: CGFloat = 7
    static let topEdgeHeight: CGFloat = 1.5

    static let activeMinWidth: CGFloat = 160
    static let activeTerminalMinWidth: CGFloat = 104
    static let activeMaxWidth: CGFloat = 260
    static let inactiveNotebookMinWidth: CGFloat = 96
    static let inactiveNotebookMaxWidth: CGFloat = 200
    static let inactiveMachineMinWidth: CGFloat = 84
    static let inactiveMachineMaxWidth: CGFloat = 160
    static let inactiveTerminalMinWidth: CGFloat = 74
    static let inactiveTerminalMaxWidth: CGFloat = 150

    /// The strip's widths, heights, hit areas and point sizes of text and
    /// symbols at `scale` times its standard text size.
    struct Metrics: Equatable {
        let scale: CGFloat

        init(scale: CGFloat = 1) {
            self.scale = scale
        }

        /// The scale for a strip `containerWidth` wide: larger text grows it
        /// only as far as the selected tab, at its narrowest, still fits beside
        /// the + button. A width of 0, not yet known, doesn't limit it.
        init(scale: CGFloat, containerWidth: CGFloat) {
            let narrowest = TabStripLayout.leadingPadding + TabStripLayout.activeMinWidth
                + TabStripLayout.tabSpacing + TabStripLayout.newTabButtonSize + TabStripLayout.trailingPadding
            guard scale > 1, containerWidth > 0 else {
                self.init(scale: scale)
                return
            }
            self.init(scale: min(scale, max(1, containerWidth / narrowest)))
        }

        /// A length scaled and rounded to half points; as given at scale 1.
        func length(_ value: CGFloat) -> CGFloat {
            scale == 1 ? value : (value * scale * 2).rounded() / 2
        }

        /// A tab title as drawn.
        func titleSize(isSelected: Bool, isMonospace: Bool) -> CGFloat {
            if isMonospace { return (isSelected ? 13 : 12) * scale }
            return (isSelected ? 13.5 : 12.5) * scale
        }

        /// The letters in a notebook's language badge.
        func badgeTextSize(isSelected: Bool) -> CGFloat { (isSelected ? 8.5 : 7.5) * scale }
        func referenceSymbolSize(isSelected: Bool) -> CGFloat { (isSelected ? 12.5 : 11.5) * scale }
        /// A terminal tab's `>_`.
        func promptSize(isSelected: Bool) -> CGFloat { (isSelected ? 12.5 : 11.5) * scale }
        var machineSymbolSize: CGFloat { 12.5 * scale }
        var closeSymbolSize: CGFloat { 9 * scale }
        var warningSymbolSize: CGFloat { 9 * scale }
        var plusSymbolSize: CGFloat { 13 * scale }

        var stripHeight: CGFloat { length(TabStripLayout.stripHeight) }
        var activeTabHeight: CGFloat { length(TabStripLayout.activeTabHeight) }
        var inactiveNotebookHeight: CGFloat { length(TabStripLayout.inactiveNotebookHeight) }
        var inactiveCapsuleHeight: CGFloat { length(TabStripLayout.inactiveCapsuleHeight) }
        var tabSpacing: CGFloat { length(TabStripLayout.tabSpacing) }
        var leadingPadding: CGFloat { length(TabStripLayout.leadingPadding) }
        var trailingPadding: CGFloat { length(TabStripLayout.trailingPadding) }
        var newTabButtonSize: CGFloat { length(TabStripLayout.newTabButtonSize) }
        var separatorWidth: CGFloat { length(TabStripLayout.separatorWidth) }
        var separatorHorizontalMargin: CGFloat { length(TabStripLayout.separatorHorizontalMargin) }
        var activeCornerRadius: CGFloat { length(TabStripLayout.activeCornerRadius) }
        var inactiveNotebookCornerRadius: CGFloat { length(TabStripLayout.inactiveNotebookCornerRadius) }
        var inactiveTerminalCornerRadius: CGFloat { length(TabStripLayout.inactiveTerminalCornerRadius) }
        var topEdgeHeight: CGFloat { length(TabStripLayout.topEdgeHeight) }
        var activeMinWidth: CGFloat { length(TabStripLayout.activeMinWidth) }
        var activeTerminalMinWidth: CGFloat { length(TabStripLayout.activeTerminalMinWidth) }
        var activeMaxWidth: CGFloat { length(TabStripLayout.activeMaxWidth) }
        var inactiveNotebookMinWidth: CGFloat { length(TabStripLayout.inactiveNotebookMinWidth) }
        var inactiveNotebookMaxWidth: CGFloat { length(TabStripLayout.inactiveNotebookMaxWidth) }
        var inactiveMachineMinWidth: CGFloat { length(TabStripLayout.inactiveMachineMinWidth) }
        var inactiveMachineMaxWidth: CGFloat { length(TabStripLayout.inactiveMachineMaxWidth) }
        var inactiveTerminalMinWidth: CGFloat { length(TabStripLayout.inactiveTerminalMinWidth) }
        var inactiveTerminalMaxWidth: CGFloat { length(TabStripLayout.inactiveTerminalMaxWidth) }
    }

    struct ItemFrame: Equatable {
        let id: UUID
        let width: CGFloat
        let minWidth: CGFloat
        let maxWidth: CGFloat
        let truncatesTitle: Bool
    }

    struct Result: Equatable {
        let items: [ItemFrame]
        /// Index of the tab immediately preceding the document/environment
        /// separator, or `nil` when all tabs belong to one group.
        let separatorAfterIndex: Int?
        let contentWidth: CGFloat
        let scrollAreaWidth: CGFloat
        let overflows: Bool
        let availableWidth: CGFloat

        func item(for id: UUID) -> ItemFrame? {
            items.first { $0.id == id }
        }
    }

    /// Computes the detail-column width from a window's full width, sidebar
    /// visibility, and optional inspector width.
    static func detailWidth(
        windowWidth: CGFloat,
        sidebarShown: Bool,
        sidebarWidth: CGFloat = 240,
        inspectorShown: Bool = false,
        inspectorWidth: CGFloat = 280
    ) -> CGFloat {
        let afterSidebar = sidebarShown ? max(0, windowWidth - sidebarWidth) : windowWidth
        return inspectorShown ? max(0, afterSidebar - inspectorWidth) : afterSidebar
    }

    /// Default character-width estimator when no `NSFont` measurement closure
    /// is supplied (used on iOS builds and deterministic unit tests).
    static func defaultTextWidth(_ title: String, isSelected: Bool, isMonospace: Bool) -> CGFloat {
        let perChar: CGFloat
        if isMonospace {
            perChar = isSelected ? 7.9 : 7.3
        } else {
            perChar = isSelected ? 7.6 : 6.9
        }
        return ceil(CGFloat(title.count) * perChar)
    }

    /// Computes tab widths, truncation flags, separator position, and scroll
    /// container bounds for `tabs` inside a detail area of `containerWidth`.
    /// `textWidth` measures a title at `metrics`' text size; nil estimates it.
    static func compute(
        tabs: [WorkspaceTabDescriptor],
        selectedID: UUID?,
        containerWidth: CGFloat,
        metrics: Metrics = Metrics(),
        textWidth: ((String, Bool, Bool) -> CGFloat)? = nil
    ) -> Result {
        let measure: (String, Bool, Bool) -> CGFloat = textWidth ?? { (title: String, isSelected: Bool, isMonospace: Bool) -> CGFloat in
            let width = TabStripLayout.defaultTextWidth(title, isSelected: isSelected, isMonospace: isMonospace)
            return ceil(width * metrics.scale)
        }
        let availableWidth = max(0, containerWidth - metrics.leadingPadding - metrics.trailingPadding)
        guard !tabs.isEmpty else {
            return Result(
                items: [],
                separatorAfterIndex: nil,
                contentWidth: 0,
                scrollAreaWidth: 0,
                overflows: false,
                availableWidth: availableWidth
            )
        }

        let separatorAfterIndex = boundaryIndex(in: tabs)
        let separatorSlot = separatorAfterIndex != nil
            ? (metrics.separatorWidth + metrics.separatorHorizontalMargin * 2)
            : 0

        struct Draft {
            let id: UUID
            let minWidth: CGFloat
            let maxWidth: CGFloat
            let naturalWidth: CGFloat
            var width: CGFloat
        }

        var drafts: [Draft] = tabs.map { tab in
            let isSelected = tab.id == selectedID
            let bounds = widthBounds(for: tab, isSelected: isSelected, metrics: metrics)
            let chrome = horizontalChrome(for: tab, isSelected: isSelected, metrics: metrics)
            let text = measure(tab.title, isSelected, tab.kind == .terminal)
            let natural = ceil(chrome + text)
            let clamped = min(bounds.max, max(bounds.min, natural))
            return Draft(
                id: tab.id,
                minWidth: bounds.min,
                maxWidth: bounds.max,
                naturalWidth: natural,
                width: clamped
            )
        }

        let gapCount = CGFloat(max(0, tabs.count - 1))
        let fixedOverhead = gapCount * metrics.tabSpacing + separatorSlot
        let plusReserve = metrics.tabSpacing + metrics.newTabButtonSize
        let maxTabsBudget = max(0, availableWidth - plusReserve)

        func sumWidths() -> CGFloat {
            drafts.reduce(0) { $0 + $1.width } + fixedOverhead
        }

        var contentWidth = sumWidths()
        if contentWidth > maxTabsBudget {
            // Compress unselected tabs first, preserving the selected tab's
            // legible width before squeezing it down to its floor.
            let excess = contentWidth - maxTabsBudget
            let unselectedIndices = drafts.indices.filter { drafts[$0].id != selectedID }
            let unselectedSlack = unselectedIndices.reduce(CGFloat(0)) {
                $0 + max(0, drafts[$1].width - drafts[$1].minWidth)
            }
            if unselectedSlack > 0 {
                let take = min(excess, unselectedSlack)
                let ratio = take / unselectedSlack
                for i in unselectedIndices {
                    let slack = max(0, drafts[i].width - drafts[i].minWidth)
                    // A scaled minimum can be a half point, which `floor` would pass.
                    drafts[i].width = max(drafts[i].minWidth, floor(drafts[i].width - slack * ratio))
                }
            }
            contentWidth = sumWidths()
            if contentWidth > maxTabsBudget, let selectedIndex = drafts.firstIndex(where: { $0.id == selectedID }) {
                let slack = max(0, drafts[selectedIndex].width - drafts[selectedIndex].minWidth)
                let take = min(contentWidth - maxTabsBudget, slack)
                drafts[selectedIndex].width -= take
                contentWidth = sumWidths()
            }
        }

        let overflows = contentWidth > maxTabsBudget
        let scrollAreaWidth = overflows ? maxTabsBudget : contentWidth

        let items = drafts.map { draft in
            ItemFrame(
                id: draft.id,
                width: draft.width,
                minWidth: draft.minWidth,
                maxWidth: draft.maxWidth,
                truncatesTitle: draft.naturalWidth > draft.width
            )
        }

        return Result(
            items: items,
            separatorAfterIndex: separatorAfterIndex,
            contentWidth: contentWidth,
            scrollAreaWidth: scrollAreaWidth,
            overflows: overflows,
            availableWidth: availableWidth
        )
    }

    private static func boundaryIndex(in tabs: [WorkspaceTabDescriptor]) -> Int? {
        guard let lastDoc = tabs.lastIndex(where: { $0.group == .document }),
              lastDoc + 1 < tabs.count,
              tabs[(lastDoc + 1)...].contains(where: { $0.group == .environment })
        else { return nil }
        return lastDoc
    }

    private static func widthBounds(
        for tab: WorkspaceTabDescriptor,
        isSelected: Bool,
        metrics: Metrics
    ) -> (min: CGFloat, max: CGFloat) {
        if isSelected {
            let minW = tab.kind == .terminal ? metrics.activeTerminalMinWidth : metrics.activeMinWidth
            return (minW, metrics.activeMaxWidth)
        }
        switch tab.kind {
        case .notebook, .editor, .reference:
            return (metrics.inactiveNotebookMinWidth, metrics.inactiveNotebookMaxWidth)
        case .machine:
            return (metrics.inactiveMachineMinWidth, metrics.inactiveMachineMaxWidth)
        case .terminal:
            return (metrics.inactiveTerminalMinWidth, metrics.inactiveTerminalMaxWidth)
        }
    }

    private static func horizontalChrome(
        for tab: WorkspaceTabDescriptor,
        isSelected: Bool,
        metrics: Metrics
    ) -> CGFloat {
        let length = metrics.length
        let padding = 2 * length(isSelected ? 18 : 12)
        let leading: CGFloat = {
            switch tab.kind {
            case .notebook, .editor:
                guard tab.badge != nil else { return 0 }
                return isSelected ? (length(18) + length(9)) : (length(15) + length(8))
            case .reference:
                // The books mark shows even without a language badge.
                return isSelected ? (length(18) + length(9)) : (length(15) + length(8))
            case .machine:
                return isSelected ? (length(16) + length(8)) : (length(16) + length(7))
            case .terminal:
                return isSelected ? (length(18) + length(8)) : (length(16) + length(7))
            }
        }()
        let trailing: CGFloat = {
            guard tab.kernelKind != nil else { return 0 }
            let dotWidth = length(tab.kernelKind == .working ? 10 : 7)
            let gap = length(isSelected ? 9 : 8)
            return dotWidth + gap
        }()
        return padding + leading + trailing
    }
}
