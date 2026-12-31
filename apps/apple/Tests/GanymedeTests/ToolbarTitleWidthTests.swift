#if os(macOS)
import XCTest

/// The Mac toolbar's title gives way to the kernel's chip and Run (#1561).
final class ToolbarTitleWidthTests: XCTestCase {
    private func header(missing: Bool = false, state: String? = "idle") -> HeaderStatus {
        HeaderStatus(
            savedOn: "This Mac", runsOn: "This Mac", dirty: false, locked: false,
            kernel: "Python 3", language: "python", kernelMissing: missing, status: state)
    }

    private func cap(
        detail: CGFloat, sidebar: Bool = true, chip: CGFloat = 200, extras: Int = 0
    ) -> CGFloat {
        ToolbarTitleWidth.most(detailWidth: detail, sidebarShown: sidebar, chipWidth: chip, extras: extras)
    }

    func testAWideWindowGivesTheWidestTitle() {
        XCTAssertEqual(cap(detail: 1600), ToolbarTitleWidth.widest)
        XCTAssertEqual(cap(detail: ToolbarTitleWidth.widestDetail, sidebar: false, chip: 700, extras: 8),
                       ToolbarTitleWidth.widest)
    }

    /// The window that failed: 1000 points with the sidebar, and a kernel
    /// that isn't installed. A 232 point title went into overflow there.
    func testAMissingKernelsChipNarrowsTheTitle() {
        let chip = ToolbarTitleWidth.chipWidth(header: header(missing: true, state: nil), kernelName: "Python 3")
        let most = cap(detail: 752, chip: chip)
        XCTAssertLessThan(most, 232)
        XCTAssertGreaterThanOrEqual(most, ToolbarTitleWidth.narrowest)
    }

    func testAnUnmeasuredWindowGivesTheWidestTitle() {
        XCTAssertEqual(cap(detail: 0), ToolbarTitleWidth.widest)
    }

    func testTheTitleKeepsItsNarrowestWidth() {
        XCTAssertEqual(cap(detail: 300), ToolbarTitleWidth.narrowest)
    }

    func testEachExtraNarrowsTheTitle() {
        XCTAssertEqual(cap(detail: 752), 257)
        XCTAssertEqual(cap(detail: 752, extras: 1), 209)
        XCTAssertEqual(cap(detail: 752, extras: 2), 161)
    }

    func testEachItemThatComesAndGoesCounts() {
        func extras(muted: Bool = false, update: Bool = false, _ change: (inout PageState) -> Void = { _ in }) -> Int {
            var page = PageState()
            page.hasNotebook = true
            change(&page)
            return ToolbarTitleWidth.extras(page, muted: muted, updateReady: update)
        }
        XCTAssertEqual(extras(), 0)
        XCTAssertEqual(extras(muted: true), 1)
        XCTAssertEqual(extras(update: true), 1)
        XCTAssertEqual(extras { $0.trusted = false }, 1)
        XCTAssertEqual(extras { $0.accessWanted = ["run"] }, 1)
        XCTAssertEqual(extras { $0.accessWanted = [] }, 0)
        XCTAssertEqual(extras { $0.isJournal = true }, 4)
        XCTAssertEqual(extras(muted: true, update: true) {
            $0.trusted = false
            $0.accessWanted = ["run"]
            $0.isJournal = true
        }, 8)
    }

    func testAHiddenSidebarLeavesLessAtTheSameDetailWidth() {
        XCTAssertLessThan(cap(detail: 752, sidebar: false), cap(detail: 752))
    }

    func testTheTitleKeepsItsWidthAsTheKernelsStateChanges() {
        let idle = ToolbarTitleWidth.chipWidth(header: header(), kernelName: "Python 3")
        let connecting = ToolbarTitleWidth.chipWidth(header: header(state: "connecting"), kernelName: "Python 3")
        XCTAssertEqual(cap(detail: 752, chip: idle), cap(detail: 752, chip: connecting))
    }
}
#endif
