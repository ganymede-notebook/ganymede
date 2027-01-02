import Foundation

/// DuckDB SQL's tokens for SQL written inside code in the agent's replies
/// (#1536). The web parses it with `@codemirror/lang-sql` and the dialect in
/// `apps/web/src/lib/sql-highlight.ts`; there is no tree-sitter grammar of that
/// size and dialect, so this follows lang-sql's tokenizer for PostgreSQL.
enum AgentSQLHighlight {
    // The dialect's words. `agent-sql-words.test.ts` compares them with
    // `duckdbDialect`, so they can't drift.
    private static let keywordList = """
    absolute action add after all allocate alter and any are as asc assertion at authorization before
    begin between both breadth by call cascade cascaded case cast catalog check close collate collation
    column commit condition connect connection constraint constraints constructor continue corresponding
    count create cross cube current current_date current_default_transform_group
    current_transform_group_for_type current_path current_role current_time current_timestamp
    current_user cursor cycle data day deallocate declare default deferrable deferred delete depth deref
    desc describe descriptor deterministic diagnostics disconnect distinct do domain drop dynamic each
    else elseif end end-exec equals escape except exception exec execute exists exit external fetch first
    for foreign found from free full function general get global go goto grant group grouping handle
    having hold hour identity if immediate in indicator initially inner inout input insert intersect into
    is isolation join key language last lateral leading leave left level like limit local localtime
    localtimestamp locator loop map match method minute modifies module month names natural nesting new
    next no none not of old on only open option or order ordinality out outer output overlaps pad
    parameter partial path prepare preserve primary prior privileges procedure public read reads
    recursive redo ref references referencing relative release repeat resignal restrict result return
    returns revoke right role rollback rollup routine row rows savepoint schema scroll search second
    section select session session_user set sets signal similar size some space specific specifictype sql
    sqlexception sqlstate sqlwarning start state static system_user table temporary then timezone_hour
    timezone_minute to trailing transaction translation treat trigger under undo union unique unnest
    until update usage user using value values view when whenever where while with without work write
    year zone abort abs absent access according ada admin aggregate alias also always analyse analyze
    array_agg array_max_cardinality asensitive assert assignment asymmetric atomic attach attribute
    attributes avg backward base64 begin_frame begin_partition bernoulli bit_length blocked bom cache
    called cardinality catalog_name ceil ceiling chain char_length character_length character_set_catalog
    character_set_name character_set_schema characteristics characters checkpoint class class_origin
    cluster coalesce cobol collation_catalog collation_name collation_schema collect column_name columns
    command_function command_function_code comment comments committed concurrently condition_number
    configuration conflict connection_name constant constraint_catalog constraint_name constraint_schema
    contains content control conversion convert copy corr cost covar_pop covar_samp csv cume_dist
    current_catalog current_row current_schema cursor_name database datalink datatype
    datetime_interval_code datetime_interval_precision db debug defaults defined definer degree delimiter
    delimiters dense_rank depends derived detach detail dictionary disable discard dispatch dlnewcopy
    dlpreviouscopy dlurlcomplete dlurlcompleteonly dlurlcompletewrite dlurlpath dlurlpathonly
    dlurlpathwrite dlurlscheme dlurlserver dlvalue document dump dynamic_function dynamic_function_code
    element elsif empty enable encoding encrypted end_frame end_partition endexec enforced enum errcode
    error event every exclude excluding exclusive exp explain expression extension extract family file
    filter final first_value flag floor following force foreach fortran forward frame_row freeze fs
    functions fusion generated granted greatest groups handler header hex hierarchy hint id ignore ilike
    immediately immutable implementation implicit import include including increment indent index indexes
    info inherit inherits inline insensitive instance instantiable instead integrity intersection invoker
    isnull key_member key_type label lag last_value lead leakproof least length library like_regex link
    listen ln load location lock locked log logged lower mapping matched materialized max max_cardinality
    maxvalue member merge message message_length message_octet_length message_text min minvalue mod mode
    more move multiset mumps name namespace nfc nfd nfkc nfkd nil normalize normalized nothing notice
    notify notnull nowait nth_value ntile nullable nullif nulls number occurrences_regex octet_length
    octets off offset oids operator options ordering others over overlay overriding owned owner parallel
    parameter_mode parameter_name parameter_ordinal_position parameter_specific_catalog
    parameter_specific_name parameter_specific_schema parser partition pascal passing passthrough
    password percent percent_rank percentile_cont percentile_disc perform period permission pg_context
    pg_datatype_name pg_exception_context pg_exception_detail pg_exception_hint placing plans pli policy
    portion position position_regex power precedes preceding prepared print_strict_params procedural
    procedures program publication query quote raise range rank reassign recheck recovery refresh
    regr_avgx regr_avgy regr_count regr_intercept regr_r2 regr_slope regr_sxx regr_sxy regr_syy reindex
    rename repeatable replace replica requiring reset respect restart restore result_oid
    returned_cardinality returned_length returned_octet_length returned_sqlstate returning reverse
    routine_catalog routine_name routine_schema routines row_count row_number rowtype rule scale
    schema_name schemas scope scope_catalog scope_name scope_schema security selective self sensitive
    sequence sequences serializable server server_name setof share show simple skip slice snapshot source
    specific_name sqlcode sqlerror sqrt stable stacked standalone statement statistics stddev_pop
    stddev_samp stdin stdout storage strict strip structure style subclass_origin submultiset
    subscription substring substring_regex succeeds sum symmetric sysid system system_time table_name
    tables tablesample tablespace temp template ties token top_level_count transaction_active
    transactions_committed transactions_rolled_back transform transforms translate translate_regex
    trigger_catalog trigger_name trigger_schema trim trim_array truncate trusted type types uescape
    unbounded uncommitted unencrypted unlink unlisten unlogged unnamed untyped upper uri use_column
    use_variable user_defined_type_catalog user_defined_type_code user_defined_type_name
    user_defined_type_schema vacuum valid validate validator value_of var_pop var_samp varbinary
    variable_conflict variadic verbose version versioning views volatile warning whitespace width_bucket
    window within wrapper xmlagg xmlattributes xmlbinary xmlcast xmlcomment xmlconcat xmldeclaration
    xmldocument xmlelement xmlexists xmlforest xmliterate xmlnamespaces xmlparse xmlpi xmlquery xmlroot
    xmlschema xmlserialize xmltable xmltext xmlvalidate yes qualify pivot unpivot pivot_wider
    pivot_longer summarize pragma install macro asof positional anti semi lambda reservoir export virtual
    """
    private static let typeList = """
    array binary bit boolean char character clob date decimal double float int integer interval large
    national nchar nclob numeric object precision real smallint time timestamp varchar varying bigint
    int8 bigserial serial8 varbit bool box bytea cidr circle float8 inet int4 json jsonb line lseg
    macaddr macaddr8 money pg_lsn point polygon float4 int2 smallserial serial2 serial serial4 text
    timetz timestamptz tsquery tsvector txid_snapshot uuid xml hugeint uhugeint ubigint uinteger
    usmallint utinyint tinyint int1 struct union varint bignum bitstring blob timestamp_s timestamp_ms
    timestamp_ns datetime enum
    """
    private static let keywords = Set(keywordList.split(whereSeparator: \.isWhitespace).map(String.init))
    private static let types = Set(typeList.split(whereSeparator: \.isWhitespace).map(String.init))

    private static let operators = Set("+-*/<>=~!@#%^&|`?".utf16)

    /// The colored tokens of `text`, in UTF-16 units.
    static func spans(_ text: String) -> [AgentCodeHighlightSpan] {
        let units = Array(text.utf16)
        var spans: [AgentCodeHighlightSpan] = []
        var index = 0
        var start = 0
        func at(_ i: Int) -> UInt16 { i < units.count ? units[i] : 0 }
        func add(_ name: String) {
            spans.append(AgentCodeHighlightSpan(range: NSRange(location: start, length: index - start), name: name))
        }
        func isDigit(_ unit: UInt16) -> Bool { (0x30...0x39).contains(unit) }
        func isAlphanumeric(_ unit: UInt16) -> Bool {
            isDigit(unit) || (0x41...0x5A).contains(unit) || (0x61...0x7A).contains(unit)
        }
        func isWord(_ unit: UInt16) -> Bool { isAlphanumeric(unit) || unit == 0x5F }
        func isHex(_ unit: UInt16) -> Bool {
            isDigit(unit) || (0x41...0x46).contains(unit) || (0x61...0x66).contains(unit)
        }
        /// Past the closing `quote`, or the end.
        func literal(_ quote: UInt16, escapes: Bool = false) {
            var escaped = false
            while index < units.count {
                let unit = units[index]
                index += 1
                if unit == quote, !escaped { return }
                escaped = escapes && !escaped && unit == 0x5C
            }
        }
        func number(sawDot: Bool) {
            var sawDot = sawDot
            while true {
                if at(index) == 0x2E {
                    if sawDot { break }
                    sawDot = true
                } else if !isDigit(at(index)) {
                    break
                }
                index += 1
            }
            if at(index) == 0x45 || at(index) == 0x65 { // e
                index += 1
                if at(index) == 0x2B || at(index) == 0x2D { index += 1 }
                while isDigit(at(index)) { index += 1 }
            }
        }
        while index < units.count {
            start = index
            let next = units[index]
            let following = at(index + 1)
            index += 1
            switch next {
            case 0x20, 0x09, 0x0A, 0x0D:
                continue
            case 0x24: // $tag$…$tag$
                while isWord(at(index)) { index += 1 }
                guard at(index) == 0x24 else {
                    // As lang-sql, which takes no token here: only the `$` is
                    // passed over.
                    index = start + 1
                    continue
                }
                let tag = Array(units[(start + 1)..<index])
                index += 1
                while index < units.count {
                    if units[index] == 0x24, index + tag.count + 1 < units.count,
                       units[(index + 1)..<(index + 1 + tag.count)].elementsEqual(tag), units[index + tag.count + 1] == 0x24 {
                        index += tag.count + 2
                        break
                    }
                    index += 1
                }
                add("string")
            case 0x27: // '
                literal(next)
                add("string")
            case 0x2D where following == 0x2D: // --
                while index < units.count, units[index] != 0x0A { index += 1 }
                add("comment")
            case 0x2F where following == 0x2A: // /* */, nested
                index += 1
                var depth = 1
                while index < units.count {
                    let unit = units[index]
                    index += 1
                    if unit == 0x2A, at(index) == 0x2F {
                        depth -= 1
                        index += 1
                        if depth == 0 { break }
                    } else if unit == 0x2F, at(index) == 0x2A {
                        depth += 1
                        index += 1
                    }
                }
                add("comment")
            case 0x45 where following == 0x27, 0x65 where following == 0x27: // E'…'
                index += 1
                literal(0x27, escapes: true)
                add("string")
            case 0x4E where following == 0x27, 0x6E where following == 0x27: // N'…'
                index += 1
                literal(0x27)
                add("string")
            case 0x22: // a quoted identifier
                literal(next)
                add("string.special")
            case 0x28, 0x29, 0x3B:
                continue
            case 0x7B, 0x7D, 0x5B, 0x5D:
                add("punctuation.bracket")
            case 0x3A, 0x2C: // : , (lang-sql leaves `;` uncolored)
                add("punctuation")
            case 0x42 where following == 0x27 || following == 0x22,
                 0x62 where following == 0x27 || following == 0x22: // b'01'
                index += 1
                while at(index) == 0x30 || at(index) == 0x31 { index += 1 }
                if at(index) == following { index += 1 }
                add("number")
            case 0x30 where following == 0x78 || following == 0x58,
                 0x58 where following == 0x27,
                 0x78 where following == 0x27: // 0x1F, x'1F'
                index += 1
                while isHex(at(index)) { index += 1 }
                if following == 0x27, at(index) == 0x27 { index += 1 }
                add("number")
            case 0x2E: // .
                if isDigit(following) {
                    number(sawDot: true)
                    add("number")
                }
            case 0x30...0x39:
                number(sawDot: false)
                add("number")
            case 0x5F: // _latin1'…'
                var count = 0
                while true {
                    if at(index) == 0x27, count > 1 {
                        index += 1
                        literal(0x27)
                        add("string")
                        break
                    }
                    if !isAlphanumeric(at(index)) {
                        index = start + 1
                        break
                    }
                    index += 1
                    count += 1
                }
            default:
                if operators.contains(next) {
                    while operators.contains(at(index)) { index += 1 }
                    add("operator")
                } else if isAlphanumeric(next) {
                    while isWord(at(index)) { index += 1 }
                    // A word beside a `.` is a name, whatever it says.
                    if at(index) == 0x2E || (start > 0 && units[start - 1] == 0x2E) { continue }
                    let word = String(decoding: units[start..<index], as: UTF16.self).lowercased()
                    if word == "true" || word == "false" {
                        add("boolean")
                    } else if word == "null" || word == "unknown" || (keywords.contains(word) && !types.contains(word)) {
                        add("keyword")
                    }
                }
            }
        }
        return spans
    }
}
