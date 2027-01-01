import XCTest

/// This device's files behind `FileSource` (#737): what the sidebar did
/// with `FileManager`, unchanged.
final class LocalFileSourceTests: XCTestCase {
    private var root: URL!
    private let source = LocalFileSource()

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("LocalFileSourceTests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func exists(_ name: String) -> Bool {
        FileManager.default.fileExists(atPath: root.appendingPathComponent(name).path)
    }

    func testListsFoldersFirstInFinderOrderWithoutHiddenFiles() async throws {
        let fm = FileManager.default
        try fm.createDirectory(at: root.appendingPathComponent("moons"), withIntermediateDirectories: true)
        for name in ["Orbit 10.ipynb", "Orbit 9.ipynb", "notes.md", ".hidden"] {
            try Data().write(to: root.appendingPathComponent(name))
        }
        let entries = try await source.list(root)
        XCTAssertEqual(entries.map(\.name), ["moons", "notes.md", "Orbit 9.ipynb", "Orbit 10.ipynb"])
        XCTAssertEqual(entries.map(\.isDirectory), [true, false, false, false])
    }

    func testNewFolderIsNamedUntitledFolderThenNumbered() async throws {
        let first = try await source.newFolder(in: root)
        let second = try await source.newFolder(in: root)
        let third = try await source.newFolder(in: root)
        XCTAssertEqual([first, second, third].map(\.lastPathComponent),
                       ["untitled folder", "untitled folder 2", "untitled folder 3"])
        XCTAssertTrue(exists("untitled folder 3"))
    }

    func testNewTextFileMakesAnEmptyFileWithAnyExtensionOrNone() async throws {
        for name in ["notes.html", "Makefile", "notes.test.ts", "a.json"] {
            let url = try await source.newTextFile(in: root, named: "  \(name)\n")
            XCTAssertEqual(url.lastPathComponent, name)
            XCTAssertEqual(try Data(contentsOf: url), Data(), name)
        }
    }

    func testNewTextFileNeverReplacesAnItem() async throws {
        try Data("kept".utf8).write(to: root.appendingPathComponent("notes.txt"))
        try FileManager.default.createDirectory(
            at: root.appendingPathComponent("moons"), withIntermediateDirectories: false)
        for name in ["notes.txt", "moons"] {
            do {
                _ = try await source.newTextFile(in: root, named: name)
                XCTFail("expected an error for \(name)")
            } catch {
                XCTAssertEqual(error as? FileSourceError, .nameTaken(name))
            }
        }
        XCTAssertEqual(
            try String(contentsOf: root.appendingPathComponent("notes.txt"), encoding: .utf8), "kept")
    }

    func testNewTextFileRefusesABadNameAndMakesNothing() async throws {
        let refused: [(String, FileSourceError)] = [
            ("a/b.txt", .nameHasSlash), ("a\\b.txt", .nameHasSlash), (".env", .nameStartsWithDot),
            ("..", .nameStartsWithDot), ("x.IPynb", .notebookName),
        ]
        for (name, expected) in refused {
            do {
                _ = try await source.newTextFile(in: root, named: name)
                XCTFail("expected an error for \(name)")
            } catch {
                XCTAssertEqual(error as? FileSourceError, expected, name)
            }
        }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: root.path), [])
    }

    func testNewTextFileNameRulesAndMessages() throws {
        XCTAssertEqual(NewTextFile.initialName, "untitled.txt")
        XCTAssertNil(try NewTextFile.name(from: ""))
        XCTAssertNil(try NewTextFile.name(from: " \n "))
        XCTAssertEqual(try NewTextFile.name(from: " a.ipynb.txt "), "a.ipynb.txt")
        // A combining mark after a slash or a dot hides neither.
        XCTAssertThrowsError(try NewTextFile.name(from: "a/\u{301}")) {
            XCTAssertEqual($0 as? FileSourceError, .nameHasSlash)
        }
        XCTAssertThrowsError(try NewTextFile.name(from: ".\u{301}")) {
            XCTAssertEqual($0 as? FileSourceError, .nameStartsWithDot)
        }
        XCTAssertEqual(
            FileSourceError.nameTaken("notes.txt").localizedDescription,
            "“notes.txt” already exists. Choose another name.")
        XCTAssertEqual(FileSourceError.nameHasSlash.localizedDescription, "A name can’t contain “/” or “\\”.")
        XCTAssertEqual(FileSourceError.nameStartsWithDot.localizedDescription, "A name can’t start with “.”.")
        XCTAssertEqual(
            FileSourceError.notebookName.localizedDescription,
            "New Notebook makes notebooks. Choose another extension.")
    }

    func testRenameMovesTheItemInItsFolder() async throws {
        try Data("x".utf8).write(to: root.appendingPathComponent("Io.ipynb"))
        let moved = try await source.rename(root.appendingPathComponent("Io.ipynb"), to: "Europa.ipynb")
        XCTAssertEqual(moved.lastPathComponent, "Europa.ipynb")
        XCTAssertFalse(exists("Io.ipynb"))
        XCTAssertTrue(exists("Europa.ipynb"))
    }

    func testRenameRefusesABadNameAndAnExistingTarget() async throws {
        try Data().write(to: root.appendingPathComponent("Io.ipynb"))
        try Data().write(to: root.appendingPathComponent("Europa.ipynb"))
        do {
            _ = try await source.rename(root.appendingPathComponent("Io.ipynb"), to: "a/b")
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? FileSourceError, .badName("a/b"))
        }
        do {
            _ = try await source.rename(root.appendingPathComponent("Io.ipynb"), to: "Europa.ipynb")
            XCTFail("expected an error")
        } catch {
            XCTAssertTrue(exists("Io.ipynb"), "nothing is overwritten")
        }
    }

    func testDuplicateNamesCopiesAsFinderDoes() async throws {
        try Data("x".utf8).write(to: root.appendingPathComponent("Io.ipynb"))
        let first = try await source.duplicate(root.appendingPathComponent("Io.ipynb"))
        let second = try await source.duplicate(root.appendingPathComponent("Io.ipynb"))
        XCTAssertEqual(first.lastPathComponent, "Io copy.ipynb")
        XCTAssertEqual(second.lastPathComponent, "Io copy 2.ipynb")
        XCTAssertEqual(try String(contentsOf: second, encoding: .utf8), "x")
        try FileManager.default.createDirectory(at: root.appendingPathComponent("moons"), withIntermediateDirectories: true)
        let folder = try await source.duplicate(root.appendingPathComponent("moons"))
        XCTAssertEqual(folder.lastPathComponent, "moons copy")
    }

    /// On a Mac the item must end up in the Trash. On iOS the move can be
    /// refused in a test sandbox, which leaves the item where it was.
    func testDeleteMovesTheItemToTheTrash() async throws {
        let file = root.appendingPathComponent("Io.ipynb")
        try Data("x".utf8).write(to: file)
        #if os(macOS)
        // Through `delete` itself, which says where the item went.
        let deletedIo = try await source.delete(file)
        let trashedIo = try XCTUnwrap(deletedIo)
        defer { try? FileManager.default.removeItem(at: trashedIo) }
        XCTAssertFalse(exists("Io.ipynb"), "gone from the folder")
        XCTAssertTrue(FileManager.default.fileExists(atPath: trashedIo.path), "in the Trash")
        XCTAssertTrue(trashedIo.path.contains(".Trash"), trashedIo.path)
        let other = root.appendingPathComponent("Europa.ipynb")
        try Data().write(to: other)
        let deletedEuropa = try await source.delete(other)
        let trashedEuropa = try XCTUnwrap(deletedEuropa)
        defer { try? FileManager.default.removeItem(at: trashedEuropa) }
        XCTAssertFalse(exists("Europa.ipynb"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: trashedEuropa.path), "in the Trash")
        #else
        do {
            try await source.delete(file)
            XCTAssertFalse(exists("Io.ipynb"))
        } catch {
            XCTAssertTrue(exists("Io.ipynb"), "a refused delete leaves the item")
        }
        #endif
    }

    func testNamesOfDotAndDotDotAreRefused() async throws {
        for bad in [".", "..", "", "a/b"] {
            XCTAssertFalse(FileSourceError.isValidName(bad), bad)
        }
        XCTAssertTrue(FileSourceError.isValidName(".hidden"))
    }

    func testReadsTextAndMapsServerPaths() async throws {
        let file = root.appendingPathComponent("a.txt")
        try Data("héllo".utf8).write(to: file)
        let text = try await source.readText(file)
        XCTAssertEqual(text, "héllo")
        try Data([0xFF, 0xFE, 0x00]).write(to: root.appendingPathComponent("bin"))
        let binary = try await source.readText(root.appendingPathComponent("bin"))
        XCTAssertNil(binary, "not UTF-8")
        XCTAssertEqual(source.serverPath(file), FolderEntry.serverPath(file))
        XCTAssertEqual(source.serverPath(URL(fileURLWithPath: "/Users/me/Io.ipynb")), "Users/me/Io.ipynb")
    }

    /// The iPad's server is rooted at its notebook folder (#757).
    func testServerPathsWithARootAreRelativeToIt() {
        let rooted = LocalFileSource(root: root)
        XCTAssertEqual(rooted.serverPath(root.appendingPathComponent("Io.ipynb")), "Io.ipynb")
        XCTAssertEqual(rooted.serverPath(root.appendingPathComponent("moons/Europa.ipynb")), "moons/Europa.ipynb")
        XCTAssertEqual(rooted.serverPath(root), "", "the root itself")
        // Not under the root, nor merely sharing its prefix: the absolute form.
        XCTAssertEqual(rooted.serverPath(URL(fileURLWithPath: "/Users/me/Io.ipynb")), "Users/me/Io.ipynb")
        let sibling = root.deletingLastPathComponent().appendingPathComponent(root.lastPathComponent + "2/a.txt")
        XCTAssertEqual(rooted.serverPath(sibling), FolderEntry.serverPath(sibling))
        // Without a root, as before.
        XCTAssertEqual(source.serverPath(root.appendingPathComponent("Io.ipynb")),
                       FolderEntry.serverPath(root.appendingPathComponent("Io.ipynb")))
    }

    func testARootedSourceStillOperatesOnTheURLsItIsGiven() async throws {
        let rooted = LocalFileSource(root: root)
        let folder = try await rooted.newFolder(in: root)
        XCTAssertEqual(rooted.serverPath(folder), "untitled folder")
        let listed = try await rooted.list(root)
        XCTAssertEqual(listed.map(\.name), ["untitled folder"])
    }

    /// The iPad deletes for good: its alert says it can't be undone.
    func testDeletingForGoodRemovesTheItemAndReturnsNoTrashCopy() async throws {
        let file = root.appendingPathComponent("Io.ipynb")
        try Data("x".utf8).write(to: file)
        let deleter = LocalFileSource(root: root, deletesForGood: true)
        let trashed = try await deleter.delete(file)
        XCTAssertNil(trashed)
        XCTAssertFalse(exists("Io.ipynb"))
        try FileManager.default.createDirectory(at: root.appendingPathComponent("moons/inner"), withIntermediateDirectories: true)
        try await deleter.delete(root.appendingPathComponent("moons"))
        XCTAssertFalse(exists("moons"), "a folder with its contents")
    }

    /// The sidebar's default on the iPad and iPhone: rooted, and deletes for good.
    func testTheNotebookFolderSourceIsRootedAndDeletesForGood() async throws {
        let source = LocalFileSource.notebookFolder(root)
        XCTAssertEqual(source.serverPath(root.appendingPathComponent("Io.ipynb")), "Io.ipynb")
        let file = root.appendingPathComponent("Io.ipynb")
        try Data("x".utf8).write(to: file)
        let trashed = try await source.delete(file)
        XCTAssertNil(trashed)
        XCTAssertFalse(exists("Io.ipynb"))
    }
}
