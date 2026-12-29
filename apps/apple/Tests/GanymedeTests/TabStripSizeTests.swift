#if os(macOS)
import AppKit
import SwiftUI
import XCTest

/// The Mac tab strip and its drag image at the interface's text size (#1451),
/// hosted, with the chip frames a drag sees.
@MainActor
final class TabStripSizeTests: XCTestCase {
    func testAHostedStripFollowsTheSize() throws {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        // Within CI's 1024-point screen, as a window is no wider than its screen.
        for width in [CGFloat(320), 900] {
            setSize(nil)
            let tabs = self.tabs()
            let window = open(tabs: tabs, width: width)
            defer {
                TabDragCoordinator.shared.unregisterStrip(windowNumber: window.windowNumber)
                window.close()
            }
            XCTAssertTrue(pump(window) { selected(in: window, tabs)?.height == TabStripLayout.activeTabHeight })
            XCTAssertEqual(strip(in: window)?.stripFrame.height, TabStripLayout.stripHeight)

            setSize(CodeFont.maxSize)
            let metrics = TabStripLayout.Metrics(
                scale: CGFloat(InterfaceFonts(size: CodeFont.maxSize).scale), containerWidth: width)
            XCTAssertTrue(
                pump(window) {
                    abs((strip(in: window)?.stripFrame.height ?? 0) - metrics.stripHeight) < 1
                        && abs((selected(in: window, tabs)?.height ?? 0) - metrics.activeTabHeight) < 1
                },
                "at \(width): \(String(describing: strip(in: window)))"
            )
            let frame = try XCTUnwrap(strip(in: window)).stripFrame
            let chip = try XCTUnwrap(selected(in: window, tabs))
            XCTAssertGreaterThanOrEqual(chip.minX, frame.minX - 1, "at \(width)")
            XCTAssertLessThanOrEqual(chip.maxX, frame.maxX + 1, "at \(width)")
            XCTAssertGreaterThanOrEqual(chip.minY, frame.minY - 1, "at \(width)")
            XCTAssertLessThanOrEqual(chip.maxY, frame.maxY + 1, "at \(width)")
            XCTAssertEqual(strip(in: window)?.leadingPadding, metrics.leadingPadding)
            XCTAssertEqual(window.frame.width, width, accuracy: 0.5, "content widened the window")

            setSize(nil)
            XCTAssertTrue(pump(window) { selected(in: window, tabs)?.height == TabStripLayout.activeTabHeight })
        }
    }

    /// Resizing the tabs keeps the selected one in sight.
    func testTheSelectedTabStaysInSightWhenTheSizeChanges() {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        setSize(nil)
        let extra = ["workmbp", "studio", "server"].map { WorkspaceTabDescriptor.machine(id: UUID(), name: $0) }
        let tabs = self.tabs() + extra
        let window = open(tabs: tabs, selected: tabs.last?.id, width: 900)
        defer {
            TabDragCoordinator.shared.unregisterStrip(windowNumber: window.windowNumber)
            window.close()
        }
        let chip = { self.strip(in: window)?.tabFrames.first { $0.id == tabs.last?.id }?.frame }
        let inSight = { (height: CGFloat) -> Bool in
            guard let frame = self.strip(in: window)?.stripFrame, let chip = chip() else { return false }
            return abs(chip.height - height) < 1 && chip.minX >= frame.minX - 1 && chip.maxX <= frame.maxX + 1
        }
        XCTAssertTrue(pump(window) { inSight(TabStripLayout.activeTabHeight) })

        setSize(CodeFont.maxSize)
        let metrics = TabStripLayout.Metrics(
            scale: CGFloat(InterfaceFonts(size: CodeFont.maxSize).scale), containerWidth: 900)
        XCTAssertTrue(pump(window) { inSight(metrics.activeTabHeight) }, "\(String(describing: chip()))")
    }

    /// A chip's title is drawn at the strip's text size, the size it is
    /// measured at. Two titles' widths differ by their text alone.
    func testAChipsTitleGrowsAsItIsMeasured() {
        let large = TabStripLayout.Metrics(scale: CGFloat(InterfaceFonts(size: CodeFont.maxSize).scale))
        let cases: [(kind: WorkspaceTabKind, isSelected: Bool)] = [
            (.notebook, true), (.notebook, false), (.terminal, false),
        ]
        for (kind, isSelected) in cases {
            let drawn = { (metrics: TabStripLayout.Metrics) -> CGFloat in
                self.chipWidth(Self.longTitle, kind, isSelected, metrics)
                    - self.chipWidth(Self.shortTitle, kind, isSelected, metrics)
            }
            let measured = { (title: String) -> CGFloat in
                WorkspaceTabStrip.measureTitle(
                    title, isSelected: isSelected, isMonospace: kind == .terminal, metrics: large)
            }
            let grown = drawn(large)
            XCTAssertGreaterThan(grown, drawn(TabStripLayout.Metrics()) * 1.8, "\(kind), \(isSelected)")
            let expected = measured(Self.longTitle) - measured(Self.shortTitle)
            XCTAssertEqual(grown, expected, accuracy: max(3, expected * 0.03), "\(kind), \(isSelected)")
        }
    }

    /// The header grows while it shows, and at a size the status goes under a
    /// name that leaves it no room. Unset, it lays out as the plain row it was.
    func testTheMachineHeaderFollowsTheSize() {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        setSize(nil)
        let width: CGFloat = 700
        let (short, shortWindow) = host(MachineSurfaceHeader(name: "m4mini", reachable: false), width: width)
        defer { shortWindow.close() }
        let height = short.fittingSize.height
        setSize(CodeFont.maxSize)
        XCTAssertTrue(pump(shortWindow) { short.fittingSize.height > height * 1.5 }, "\(short.fittingSize)")
        setSize(nil)
        XCTAssertTrue(pump(shortWindow) { abs(short.fittingSize.height - height) < 0.5 }, "\(short.fittingSize)")

        let name = String(repeating: "a long machine name ", count: 6)
        var plainStatus: CGFloat = 0
        var status: CGFloat = 0
        let (plain, plainWindow) = host(
            PlainMachineHeader(name: name, onStatusWidth: { plainStatus = $0 }), width: width)
        defer { plainWindow.close() }
        let (long, longWindow) = host(
            MachineSurfaceHeader(name: name, reachable: false, onStatusWidth: { status = $0 }),
            width: width)
        defer { longWindow.close() }
        XCTAssertTrue(pump(plainWindow) { plainStatus > 0 })
        XCTAssertTrue(pump(longWindow) { status > 0 })
        XCTAssertEqual(long.fittingSize.height, plain.fittingSize.height, accuracy: 0.5)
        XCTAssertEqual(status, plainStatus, accuracy: 0.5)

        setSize(CodeFont.maxSize)
        let scale = CGFloat(InterfaceFonts(size: CodeFont.maxSize).scale)
        let full = NSHostingView(
            rootView: Text("offline · reconnecting").font(.system(size: 12 * scale)).fixedSize()
        ).fittingSize.width
        XCTAssertTrue(pump(longWindow) { abs(status - full) < 1 }, "\(status) of \(full)")

        // In a narrow pane too, where the status is cut short on its own line.
        XCTAssertTrue(pump(shortWindow) { short.fittingSize.height > height * 1.5 })
        let (narrow, narrowWindow) = host(
            MachineSurfaceHeader(name: "m4mini", reachable: false, onStatusWidth: { status = $0 }), width: 320)
        defer { narrowWindow.close() }
        XCTAssertTrue(
            pump(narrowWindow) { narrow.fittingSize.height > short.fittingSize.height * 1.2 },
            "\(narrow.fittingSize) of \(short.fittingSize)")
        XCTAssertTrue(pump(narrowWindow) { status > 100 && status < 320 }, "\(status)")
    }

    /// The drag image's panel is the scaled card's size, also when a later
    /// move reuses it.
    func testTheDragPanelFollowsTheSize() throws {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        setSize(CodeFont.maxSize)
        let root = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        let controller = WorkspaceTabController(target: .folder(root), root: root)
        // A window's only tab has nowhere to detach from.
        controller.addTerminalTab(target: .local(folder: root), sidebarRoot: root)
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 640, height: 300),
            styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let coordinator = TabDragCoordinator.shared
        defer {
            coordinator.cancelDrag()
            window.close()
        }
        let descriptor = controller.sessions[0].descriptor
        coordinator.beginDrag(
            tabID: controller.sessions[0].id, descriptor: descriptor, in: window, controller: controller)

        // No strip is registered for the window, so any point is outside it.
        for (point, size) in [
            (CGPoint(x: 500, y: 300), CodeFont.maxSize),
            (CGPoint(x: 540, y: 320), CodeFont.maxSize),
            (CGPoint(x: 540, y: 320), nil),
        ] as [(CGPoint, Double?)] {
            setSize(size)
            coordinator.updateDrag(screenPoint: point)
            let fonts = InterfaceFonts(size: size)
            let frame = try XCTUnwrap(coordinator.previewFrame)
            XCTAssertEqual(frame.width, fonts.length(220), accuracy: 1)
            XCTAssertEqual(frame.height, fonts.length(42), accuracy: 1)
            XCTAssertEqual(frame.midX, point.x, accuracy: 1)
            XCTAssertEqual(frame.minY, point.y + 14, accuracy: 1)
        }
    }

    func testTheDragImageFollowsTheSize() {
        for size in [nil, CodeFont.maxSize] as [Double?] {
            let fonts = InterfaceFonts(size: size)
            let card = TabDragPreviewCard(
                descriptor: tabs()[0], subtitle: "New Window",
                theme: ThemeStore.shared.currentTheme, fonts: fonts)
            let fitting = NSHostingView(rootView: card).fittingSize
            XCTAssertEqual(fitting.width, fonts.length(220), accuracy: 1)
            XCTAssertEqual(fitting.height, fonts.length(42), accuracy: 1)
        }
    }

    /// Every mark, symbol and shape is drawn larger at the largest size, so
    /// none keeps a fixed one. Most are hidden from accessibility, so this
    /// measures the pixels, with nothing else drawn beside them.
    func testEveryMarkGrows() throws {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        let sizes = [nil, CodeFont.maxSize] as [Double?]
        func check(_ name: String, _ heights: [CGFloat]) {
            XCTAssertGreaterThan(heights[0], 0, name)
            XCTAssertGreaterThan(heights[1], heights[0] * 1.5, "\(name) kept its size")
        }
        func tab(
            _ kind: WorkspaceTabKind, badge: Bool = false, kernel: HeaderStatus.ChipKind? = nil, title: String = ""
        ) -> WorkspaceTabDescriptor {
            WorkspaceTabDescriptor(
                id: UUID(), kind: kind, title: title, toolTip: "",
                badge: badge ? TabLanguageBadge(code: "TS", palette: .typescript) : nil,
                kernelKind: kernel, kernelLabel: kernel.map { _ in "Kernel" })
        }

        let marks: [(name: String, tab: WorkspaceTabDescriptor, hovering: Bool, white: Bool)] = [
            ("title", tab(.notebook, title: "T"), false, false),
            ("badge", tab(.notebook, badge: true), false, false),
            ("badge text", tab(.notebook, badge: true), false, true),
            ("reference", tab(.reference), false, false),
            ("machine", tab(.machine), false, false),
            ("prompt", tab(.terminal), false, false),
            ("close", tab(.notebook), true, false),
            ("missing kernel", tab(.notebook, kernel: .missing), false, false),
            ("idle kernel", tab(.notebook, kernel: .idle), false, false),
            ("stopped kernel", tab(.notebook, kernel: .stopped), false, false),
            ("busy kernel", tab(.notebook, kernel: .working), false, false),
        ]
        for mark in marks {
            check(mark.name, sizes.map { size in
                let metrics = TabStripLayout.Metrics(scale: CGFloat(InterfaceFonts(size: size).scale))
                let chip = chip(
                    mark.tab, isSelected: true, width: metrics.length(100), metrics, hovering: mark.hovering)
                // Inside the top edge and the rounded corners.
                return inkHeight(chip, white: mark.white) {
                    $0.insetBy(dx: metrics.length(12), dy: metrics.length(4))
                }
            })
        }
        for (kind, isSelected) in [(WorkspaceTabKind.notebook, true), (.notebook, false), (.machine, false)] {
            check("\(kind) chip, \(isSelected)", sizes.map { size in
                let metrics = TabStripLayout.Metrics(scale: CGFloat(InterfaceFonts(size: size).scale))
                return NSHostingView(rootView: chip(tab(kind), isSelected: isSelected, width: nil, metrics))
                    .fittingSize.height
            })
        }

        let cards: [(name: String, tab: WorkspaceTabDescriptor, subtitle: String, white: Bool)] = [
            ("title", tab(.notebook, title: "T"), "", false),
            ("subtitle", tab(.notebook), "T", false),
            ("badge", tab(.notebook, badge: true), "", false),
            ("badge text", tab(.notebook, badge: true), "", true),
            ("reference", tab(.reference), "", false),
            ("machine", tab(.machine), "", false),
            ("prompt", tab(.terminal), "", false),
        ]
        for card in cards {
            check("dragged \(card.name)", sizes.map { size in
                let fonts = InterfaceFonts(size: size)
                let view = TabDragPreviewCard(
                    descriptor: card.tab, subtitle: card.subtitle,
                    theme: ThemeStore.shared.currentTheme, fonts: fonts)
                return inkHeight(view, white: card.white) { $0.insetBy(dx: fonts.length(6), dy: fonts.length(5)) }
            })
        }

        for (name, machine, trailing) in [("machine name", "T", false), ("machine dot", "", true)] {
            check(name, sizes.map { size in
                setSize(size)
                let end = InterfaceFonts(size: size).length(40)
                // Made after the size is set, which it reads when made.
                let header = MachineSurfaceHeader(name: machine, reachable: true)
                return inkHeight(header.frame(width: 700)) { bounds in
                    CGRect(x: trailing ? bounds.maxX - end : 0, y: 2, width: end, height: bounds.height - 4)
                }
            })
        }

        var plus: [CGFloat] = []
        var separator: [CGFloat] = []
        for size in sizes {
            setSize(size)
            let tabs = [tab(.notebook), tab(.machine)]
            let window = open(tabs: tabs, width: 900)
            defer {
                TabDragCoordinator.shared.unregisterStrip(windowNumber: window.windowNumber)
                window.close()
            }
            let metrics = TabStripLayout.Metrics(scale: CGFloat(InterfaceFonts(size: size).scale))
            XCTAssertTrue(pump(window) { abs((selected(in: window, tabs)?.height ?? 0) - metrics.activeTabHeight) < 1 })
            let view = try XCTUnwrap(window.contentView)
            let chips = try XCTUnwrap(strip(in: window)).tabFrames.map {
                view.convert(window.convertFromScreen($0.frame), from: nil)
            }
            let ink = { (from: CGFloat, to: CGFloat) -> CGFloat in
                self.inkHeight(
                    in: view, CGRect(x: from, y: 1, width: to - from, height: metrics.stripHeight - 2), white: false)
            }
            separator.append(ink(chips[0].maxX + 2, chips[1].minX - 2))
            plus.append(ink(chips[1].maxX + 2, chips[1].maxX + metrics.newTabButtonSize))
        }
        check("separator", separator)
        check("plus", plus)
    }

    /// The strip's spaces and lines grow too, not only its marks (#1518):
    /// each is measured as drawn, against its standard length.
    func testSpacesAndLinesGrow() throws {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        let scale = CGFloat(InterfaceFonts(size: CodeFont.maxSize).scale)
        let plain = TabStripLayout.Metrics()
        let large = TabStripLayout.Metrics(scale: scale)

        for (metrics, factor) in [(plain, CGFloat(1)), (large, scale)] {
            func size(_ kind: WorkspaceTabKind, selected: Bool) -> CGSize {
                let tab = WorkspaceTabDescriptor(id: UUID(), kind: kind, title: "", toolTip: "")
                let view = chip(tab, isSelected: selected, width: nil, metrics)
                return NSHostingView(rootView: view.fixedSize()).fittingSize
            }
            // An empty title and no mark leave the sides' padding.
            XCTAssertEqual(size(.notebook, selected: true).width, 36 * factor, accuracy: 1, "selected sides")
            XCTAssertEqual(size(.notebook, selected: false).width, 24 * factor, accuracy: 1, "other sides")
            // A chip's height with the space under it.
            XCTAssertEqual(size(.notebook, selected: false).height, 36 * factor, accuracy: 1, "under a notebook")
            XCTAssertEqual(
                NSHostingView(
                    rootView: chip(.machine(id: UUID(), name: ""), isSelected: false, width: nil, metrics)
                ).fittingSize.height,
                35 * factor, accuracy: 1, "under a capsule")
        }

        let notebook = WorkspaceTabDescriptor(id: UUID(), kind: .notebook, title: "A", toolTip: "")
        var separatorWidths: [CGFloat] = []
        for (size, factor) in [(nil, CGFloat(1)), (CodeFont.maxSize, scale)] as [(Double?, CGFloat)] {
            setSize(size)
            let ink = try stripInk(tabs: [notebook, .machine(id: UUID(), name: "m4mini")]) { chips, _ in
                (chips[0].maxX + 2, chips[1].minX - 2)
            }
            XCTAssertEqual(ink.rect.height, 18 * factor, accuracy: 1.5, "separator")
            XCTAssertEqual(ink.stripHeight - ink.rect.maxY, 11 * factor, accuracy: 1.5, "under the separator")
            separatorWidths.append(ink.rect.width)
        }
        XCTAssertGreaterThan(separatorWidths[1], separatorWidths[0] + 0.9, "\(separatorWidths)")

        // The + button after a lone tab: the symbol sits in the middle of its
        // frame. Only at a size is it a button that keeps that frame.
        setSize(CodeFont.maxSize)
        let ink = try stripInk(tabs: [notebook]) { chips, metrics in
            (chips[0].maxX + 2, chips[0].maxX + metrics.tabSpacing + metrics.newTabButtonSize + 4)
        }
        XCTAssertEqual(ink.rect.midX - ink.chips[0].maxX, (4 + 15) * scale, accuracy: 2, "+ button's width")
        XCTAssertEqual(ink.stripHeight - ink.rect.midY, (6 + 15) * scale, accuracy: 2, "+ button and under it")
    }

    /// The strip's drop indicator follows the size. It is drawn while a tab
    /// is dragged, so this drags one past the last tab, where nothing else is.
    func testTheDropIndicatorFollowsTheSize() throws {
        let saved = CodeFont.setting
        defer { CodeFont.setting = saved }
        let root = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        let tab = WorkspaceTabDescriptor(id: UUID(), kind: .notebook, title: "A", toolTip: "")
        let coordinator = TabDragCoordinator.shared
        for (before, size) in [(CodeFont.maxSize, nil), (nil, CodeFont.maxSize)] as [(Double?, Double?)] {
            setSize(before)
            let window = open(tabs: [tab], width: 900)
            defer {
                coordinator.cancelDrag()
                coordinator.unregisterStrip(windowNumber: window.windowNumber)
                window.close()
            }
            func metrics(_ size: Double?) -> TabStripLayout.Metrics {
                TabStripLayout.Metrics(scale: CGFloat(InterfaceFonts(size: size).scale))
            }
            func isLaidOut(_ size: Double?) -> Bool {
                abs((selected(in: window, [tab])?.height ?? 0) - metrics(size).activeTabHeight) < 1
            }
            XCTAssertTrue(pump(window) { isLaidOut(before) })
            coordinator.beginDrag(
                tabID: tab.id, descriptor: tab, in: window,
                controller: WorkspaceTabController(target: .folder(root), root: root))
            // The strip finds its window's drag when it is next drawn.
            setSize(size)
            XCTAssertTrue(pump(window) { isLaidOut(size) })
            let target = try XCTUnwrap(strip(in: window))
            let last = try XCTUnwrap(target.tabFrames.first).frame
            coordinator.updateDrag(screenPoint: CGPoint(x: last.maxX + 20, y: target.stripFrame.midY))
            XCTAssertEqual(coordinator.targetWindowID, window.windowNumber)
            XCTAssertNotNil(coordinator.indicatorScreenX)

            let view = try XCTUnwrap(window.contentView)
            let expected = 36 * CGFloat(InterfaceFonts(size: size).scale)
            var height: CGFloat = 0
            _ = pump(window) {
                guard let frame = strip(in: window)?.tabFrames.first?.frame else { return false }
                let chip = view.convert(window.convertFromScreen(frame), from: nil)
                // From the tab to short of the + button's symbol.
                let from = chip.maxX + 0.5
                let area = CGRect(x: from, y: 1, width: 5, height: metrics(size).stripHeight - 2)
                height = inkHeight(in: view, area, white: false)
                return abs(height - expected) < 1.5
            }
            XCTAssertEqual(height, expected, accuracy: 1.5, "drop indicator at \(size ?? 0)")
        }
    }

    /// What a strip 900 points wide draws between two of its x positions.
    private func stripInk(
        tabs: [WorkspaceTabDescriptor], between: ([CGRect], TabStripLayout.Metrics) -> (CGFloat, CGFloat)
    ) throws -> (rect: CGRect, chips: [CGRect], stripHeight: CGFloat) {
        let window = open(tabs: tabs, width: 900)
        defer {
            TabDragCoordinator.shared.unregisterStrip(windowNumber: window.windowNumber)
            window.close()
        }
        let fonts = InterfaceFonts(setting: CodeFont.setting)
        let metrics = TabStripLayout.Metrics(scale: CGFloat(fonts.scale))
        XCTAssertTrue(pump(window) {
            strip(in: window)?.tabFrames.count == tabs.count
                && abs((selected(in: window, tabs)?.height ?? 0) - metrics.activeTabHeight) < 1
        })
        let view = try XCTUnwrap(window.contentView)
        let chips = try XCTUnwrap(strip(in: window)).tabFrames.map {
            view.convert(window.convertFromScreen($0.frame), from: nil)
        }
        let (from, to) = between(chips, metrics)
        let area = CGRect(x: from, y: 1, width: to - from, height: metrics.stripHeight - 2)
        let rect = try XCTUnwrap(inkBounds(in: view, area, white: false), "nothing drawn in \(area)")
        return (rect, chips, metrics.stripHeight)
    }

    /// The height of what `view` draws in `area` of its bounds.
    private func inkHeight(_ view: some View, white: Bool = false, in area: (CGRect) -> CGRect) -> CGFloat {
        let host = NSHostingView(rootView: view)
        host.frame = CGRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        window.orderFront(nil)
        defer { window.close() }
        var height: CGFloat = 0
        _ = pump(window) {
            height = inkHeight(in: host, area(host.bounds), white: white)
            return height > 0
        }
        return height
    }

    /// The height of the pixels in `rect` that aren't its corner's color, or
    /// with `white`, of the white ones.
    private func inkHeight(in view: NSView, _ rect: CGRect, white: Bool) -> CGFloat {
        inkBounds(in: view, rect, white: white)?.height ?? 0
    }

    /// The bounds of those pixels, in the view's coordinates.
    private func inkBounds(in view: NSView, _ rect: CGRect, white: Bool) -> CGRect? {
        guard let image = view.bitmapImageRepForCachingDisplay(in: rect) else { return nil }
        view.cacheDisplay(in: rect, to: image)
        func components(_ x: Int, _ y: Int) -> [CGFloat] {
            guard let color = image.colorAt(x: x, y: y) else { return [0, 0, 0] }
            return [color.redComponent, color.greenComponent, color.blueComponent]
        }
        let plain = components(0, 0)
        var columns = (min: Int.max, max: Int.min)
        var rows = (min: Int.max, max: Int.min)
        for y in 0..<image.pixelsHigh {
            for x in 0..<image.pixelsWide {
                let pixel = components(x, y)
                let inked = white
                    ? pixel.allSatisfy { $0 > 0.85 }
                    : zip(pixel, plain).contains { abs($0 - $1) > 0.06 }
                guard inked else { continue }
                columns = (min(columns.min, x), max(columns.max, x))
                rows = (min(rows.min, y), max(rows.max, y))
            }
        }
        guard rows.min <= rows.max else { return nil }
        let across = rect.width / CGFloat(image.pixelsWide)
        let down = rect.height / CGFloat(image.pixelsHigh)
        return CGRect(
            x: rect.minX + CGFloat(columns.min) * across,
            y: rect.minY + CGFloat(rows.min) * down,
            width: CGFloat(columns.max - columns.min + 1) * across,
            height: CGFloat(rows.max - rows.min + 1) * down)
    }

    private static let shortTitle = "Fremont"
    private static let longTitle = "Fremont Bridge counts by hour"

    /// A chip at its ideal width, with neither a badge nor a kernel's mark.
    private func chipWidth(
        _ title: String, _ kind: WorkspaceTabKind, _ isSelected: Bool, _ metrics: TabStripLayout.Metrics
    ) -> CGFloat {
        let tab = WorkspaceTabDescriptor(id: UUID(), kind: kind, title: title, toolTip: title)
        let chip = chip(tab, isSelected: isSelected, width: nil, metrics)
        return NSHostingView(rootView: chip.fixedSize()).fittingSize.width
    }

    private func chip(
        _ tab: WorkspaceTabDescriptor, isSelected: Bool, width: CGFloat?, _ metrics: TabStripLayout.Metrics,
        hovering: Bool = false
    ) -> TabChipView {
        TabChipView(
            tab: tab,
            isSelected: isSelected,
            canClose: hovering,
            canMoveToNewWindow: false,
            isDragging: false,
            allocatedWidth: width,
            palette: TabStripPalette(colorScheme: .dark),
            metrics: metrics,
            onSelect: {},
            onClose: {},
            onCloseOthers: {},
            onMoveToNewWindow: {},
            onDragChanged: {},
            onDragEnded: {},
            hovering: hovering
        )
    }

    /// The machine header as it was before it followed the size.
    private struct PlainMachineHeader: View {
        let name: String
        let onStatusWidth: (CGFloat) -> Void

        var body: some View {
            HStack(spacing: 10) {
                Text(name)
                    .font(.system(size: 18, weight: .bold))
                Text("offline · reconnecting")
                    .font(.system(size: 12))
                    .onGeometryChange(for: CGFloat.self, of: { $0.size.width }, action: { onStatusWidth($0) })
                Spacer(minLength: 0)
                Circle()
                    .frame(width: 7, height: 7)
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 12)
        }
    }

    /// `view` at `width` and the height it wants there, shown in a window.
    private func host(_ view: some View, width: CGFloat) -> (NSView, NSWindow) {
        let host = NSHostingView(
            rootView: view.frame(width: width).fixedSize(horizontal: false, vertical: true))
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: width, height: 400),
            styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.setContentSize(NSSize(width: width, height: 400))
        window.orderFront(nil)
        return (host, window)
    }

    private func tabs() -> [WorkspaceTabDescriptor] {
        [
            WorkspaceTabDescriptor(
                id: UUID(),
                kind: .notebook,
                title: "A notebook with a very long name",
                toolTip: "long.ipynb",
                badge: TabLanguageBadge(code: "SQL", palette: .sql),
                kernelKind: .working,
                kernelLabel: "Kernel busy"
            ),
            .machine(id: UUID(), name: "m4mini"),
            .terminal(id: UUID(), title: "zsh"),
        ]
    }

    private func setSize(_ size: Double?) {
        var setting = CodeFont.setting
        setting.interfaceSize = size
        CodeFont.setting = setting
    }

    private func open(
        tabs: [WorkspaceTabDescriptor], selected: UUID? = nil, width: CGFloat
    ) -> NSWindow {
        let root = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        let view = VStack(spacing: 0) {
            WorkspaceTabStrip(
                tabs: tabs,
                selectedID: selected ?? tabs.first?.id,
                newMenu: TabNewMenuItems(
                    machines: [], onNewNotebook: {}, onNewConsole: {}, onNewTerminal: {},
                    onOpenMachine: { _ in }),
                controller: WorkspaceTabController(target: .folder(root), root: root),
                onSelect: { _ in },
                onClose: { _ in },
                onCloseOthers: { _ in }
            )
            Spacer(minLength: 0)
        }
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: width, height: 300),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: view)
        window.setContentSize(NSSize(width: width, height: 300))
        window.orderFront(nil)
        return window
    }

    private func strip(in window: NSWindow) -> TabDragGeometry.TargetStrip? {
        TabDragCoordinator.shared.targetStrip(windowNumber: window.windowNumber)
    }

    private func selected(in window: NSWindow, _ tabs: [WorkspaceTabDescriptor]) -> CGRect? {
        strip(in: window)?.tabFrames.first { $0.id == tabs.first?.id }?.frame
    }

    /// Runs the run loop until `done`, for five seconds at most.
    private func pump(_ window: NSWindow, until done: () -> Bool) -> Bool {
        let limit = Date().addingTimeInterval(5)
        repeat {
            window.contentView?.layoutSubtreeIfNeeded()
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
            if done() { return true }
        } while Date() < limit
        return false
    }
}
#endif
