import Foundation
import Neon
import SwiftTreeSitter
import TreeSitterBash
import TreeSitterJavaScript
import TreeSitterJSON
import TreeSitterMarkdown
import TreeSitterPython
import TreeSitterTOML
import TreeSitterTSX
import TreeSitterTypeScript
import TreeSitterYAML

/// Each language's tree-sitter parser and highlight query (#122), which the
/// built-in agent's code blocks are colored with (`AgentCodeHighlight`).
enum Highlighting {
    /// The language's parser and queries; nil when they can't be loaded,
    /// and the file is shown without highlighting.
    static func configuration(for language: TextLanguage) -> LanguageConfiguration? {
        let js = "TreeSitterJavaScript_TreeSitterJavaScript"
        switch language {
        case .bash:
            return configuration(tree_sitter_bash(), name: "Bash", highlights: [("TreeSitterBash_TreeSitterBash", "highlights")])
        case .javascript:
            return configuration(
                tree_sitter_javascript(), name: "JavaScript", highlights: [(js, "highlights-jsx"), (js, "highlights")])
        case .json:
            return configuration(tree_sitter_json(), name: "JSON", highlights: [("TreeSitterJSON_TreeSitterJSON", "highlights")])
        case .markdown:
            return configuration(
                tree_sitter_markdown(), name: "Markdown",
                highlights: [("TreeSitterMarkdown_TreeSitterMarkdown", "highlights")])
        case .python:
            return configuration(
                tree_sitter_python(), name: "Python", highlights: [("TreeSitterPython_TreeSitterPython", "highlights")])
        case .toml:
            return configuration(tree_sitter_toml(), name: "TOML", highlights: [("TreeSitterTOML_TreeSitterTOML", "highlights")])
        // TypeScript's queries add to JavaScript's, as its tree-sitter.json says.
        case .typescript:
            return configuration(
                tree_sitter_typescript(), name: "TypeScript",
                highlights: [("TreeSitterTypeScript_TreeSitterTypeScript", "highlights"), (js, "highlights")])
        case .tsx:
            return configuration(
                tree_sitter_tsx(), name: "TSX",
                highlights: [("TreeSitterTypeScript_TreeSitterTSX", "highlights"), (js, "highlights-jsx"), (js, "highlights")])
        case .yaml:
            return configuration(tree_sitter_yaml(), name: "YAML", highlights: [("TreeSitterYAML_TreeSitterYAML", "highlights")])
        }
    }

    /// Builds a configuration from query files in the grammars' resource
    /// bundles. Only highlights are compiled: a grammar's other queries
    /// aren't needed here.
    private static func configuration(
        _ parser: OpaquePointer?,
        name: String,
        highlights: [(bundle: String, file: String)]
    ) -> LanguageConfiguration? {
        guard let parser else { return nil }
        let language = Language(parser)
        var source = Data()
        for part in highlights {
            guard let data = query(part.bundle, part.file) else { return nil }
            source.append(data)
            source.append(0x0A)
        }
        do {
            let queries: [Query.Definition: Query] = [.highlights: try Query(language: language, data: source)]
            return LanguageConfiguration(language, name: name, queries: queries)
        } catch {
            return nil
        }
    }

    /// A query file from a grammar's bundle, wherever the build put it.
    ///
    /// The app finds the SwiftPM resource bundles in its own main bundle. The
    /// test targets compile this file too and put the same bundles in their
    /// `.xctest` resources, so look in the bundle this code was built into as
    /// well; `Bundle.main` is the xctest runner there.
    private static func query(_ bundle: String, _ file: String) -> Data? {
        guard let url = resourceBundles()
            .lazy
            .compactMap({ $0.url(forResource: bundle, withExtension: "bundle") })
            .first
        else { return nil }
        for folder in ["queries", "Contents/Resources/queries"] {
            let path = url.appendingPathComponent(folder).appendingPathComponent(file + ".scm")
            if let data = try? Data(contentsOf: path) { return data }
        }
        return nil
    }

    /// Where a grammar's resource bundle can be: the app (or host) bundle,
    /// the bundle this code was compiled into, and any bundles loaded so far.
    private static func resourceBundles() -> [Bundle] {
        var bundles = [Bundle.main, Bundle(for: HighlightingBundleToken.self)]
        bundles.append(contentsOf: Bundle.allBundles)
        bundles.append(contentsOf: Bundle.allFrameworks)
        return bundles
    }
}

/// Names the bundle this module's code was compiled into, so `Highlighting`
/// can find the grammar resource bundles there as well as in `Bundle.main`.
private final class HighlightingBundleToken {}
