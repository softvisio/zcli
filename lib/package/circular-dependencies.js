import fs from "node:fs";
import path from "node:path";
import { parseSync, traverse } from "@corejslib/babel";

// Finds circular dependencies between ES modules of a package.
//
// const result = new CircularDependencies( { "cwd": "src", "dynamic": true } ).analyze();
//
// Constructor options:
//
//   cwd        directory to scan, the package root (for "imports" and "exports") is the nearest package.json above it
//   dynamic    include dynamic import( "literal" ) edges
//   tlaOnly    keep only cycles, that contain modules with top-level await
//   all        keep safe cycles too (cycles without init-time usage of imports)
//
// Every import edge has a kind:
//
//   eager         ">" imported binding is used, when the module is evaluated (extends, top-level calls, static class fields, etc.)
//   lazy          ">" imported binding is used only inside functions, methods and instance property initializers, or is re-exported
//   effect       "+>" import without used bindings, it may be required for side effects
//   dynamic      "~>" import() inside a function
//   dynamic-init "~=>" awaited import() outside of any function
//
// analyze() returns CircularDependenciesReport, a structure with the fields below. Its toString() renders it as a markdown report.
//
//   {
//       "rootDir": absolute path of the package root,
//       "filesCount": number of scanned files,
//       "tlaFiles": [ files with top-level await ],
//       "includeDynamic": boolean,
//       "unresolved": [ { "file", "specifier" } ],
//       "errors": [ { "file", "message" } ],                    // files, that can not be parsed
//       "cycles": [ {
//           "severity": "broken" | "entry-dependent" | "verify" | "safe",
//           "title": severity description,
//           "cycle": [ { "file", "kind" } ],                    // "kind" is the kind of the edge from the previous file, null for the first one
//           "files": [ all files of the group ],
//           "otherFiles": [ files of the group, that are not in the cycle ],
//           "tlaFiles": [ files of the group with top-level await ],
//           "badEntries": [ first loaded modules of the group, for which init-time imports are broken ],
//           "eagerEdges": [ { "from", "to", "kind" } ],
//           "checkEdges": [ { "from", "to", "kind" } ],
//       } ],
//       "hiddenSafeCount": number of safe cycles, omitted because "all" is false,
//   }
//
// Status properties of the report:
//
//   hasCycles       any cycles were found, including hidden safe ones
//   hasErrors       there is a cycle with init-time imports ( "broken" or "entry-dependent" )
//   hasWarnings     there is a cycle to verify manually ( "verify" )
//   hasUnresolved   there are unresolved imports
//   hasParseErrors  there are files, that can not be parsed
//   status          "error" | "warning" | "safe" | "ok"
//
// All files are relative to the package root and use "/" as a separator.

const CONDITIONS = new Set( [ "import", "node", "default" ] ),
    EXTENSIONS = new Set( [ ".js", ".mjs", ".cjs" ] ),
    IGNORE = new Set( [ "node_modules", ".git" ] ),
    RANKS = {
        "dynamic": 1,
        "lazy": 2,
        "effect": 3,
        "dynamic-init": 4,
        "eager": 5,
    },
    ARROWS = {
        "eager": "=>",
        "lazy": ">",
        "effect": "+>",
        "dynamic": "~>",
        "dynamic-init": "~=>",
    },
    SEVERITIES = [ "broken", "entry-dependent", "verify", "safe" ],
    SEVERITY_TITLES = {
        "broken": "Broken in any load order (cycle of init-time imports)",
        "entry-dependent": "Breaks depending on the entry point (init-time import inside a cycle)",
        "verify": "Side-effect imports or awaited dynamic imports inside a cycle (verify manually)",
        "safe": "Safe cycles (imports are not used at init time)",
    },
    STATIC_KINDS = new Set( [ "eager", "effect", "lazy" ] ),
    CHECK_KINDS = new Set( [ "effect", "dynamic-init" ] ),
    INSTANCE_PROPERTIES = new Set( [ "ClassProperty", "ClassPrivateProperty", "ClassAccessorProperty" ] ),
    MAX_LISTED = 10;

export class CircularDependenciesReport {
    #rootDir;
    #filesCount;
    #tlaFiles;
    #includeDynamic;
    #unresolved;
    #errors;
    #cycles;
    #hiddenSafeCount;

    constructor ( { rootDir, filesCount, tlaFiles, includeDynamic, unresolved, errors, cycles, hiddenSafeCount } ) {
        this.#rootDir = rootDir;
        this.#filesCount = filesCount;
        this.#tlaFiles = tlaFiles;
        this.#includeDynamic = includeDynamic;
        this.#unresolved = unresolved;
        this.#errors = errors;
        this.#cycles = cycles;
        this.#hiddenSafeCount = hiddenSafeCount;
    }

    // static
    static #code ( text ) {
        return "`" + text + "`";
    }

    static #limited ( list, formatter ) {
        const text = list
            .slice( 0, MAX_LISTED )
            .map( item => formatter( item ) )
            .join( ", " );

        return list.length > MAX_LISTED
            ? `${ text } and ${ list.length - MAX_LISTED } more`
            : text;
    }

    static #formatCycle ( number, item ) {
        const { severity, cycle, files, otherFiles, tlaFiles, badEntries, eagerEdges, checkEdges } = item,
            code = CircularDependenciesReport.#code,
            limited = CircularDependenciesReport.#limited,
            lines = [ "", `### ${ number }. ${ code( cycle[ 0 ].file ) } (${ files.length } files in the group)`, "", `1. ${ code( cycle[ 0 ].file ) }` ];

        for ( let i = 1; i < cycle.length; i++ ) {
            lines.push( `${ i + 1 }. ${ code( ARROWS[ cycle[ i ].kind ] ) } ${ code( cycle[ i ].file ) }` );
        }

        lines.push( "" );

        if ( eagerEdges.length ) {
            lines.push( `- **Init-time imports:** ${ limited( eagerEdges, edge => `${ code( edge.from ) } => ${ code( edge.to ) }` ) }` );
        }

        if ( severity === "entry-dependent" ) {
            lines.push( `- **Breaks, if the first loaded module of the group is** (${ badEntries.length } of ${ files.length }): ${ limited( badEntries, code ) }` );
        }

        if ( !eagerEdges.length && checkEdges.length ) {
            lines.push( `- **To verify:** ${ limited( checkEdges, edge => `${ code( edge.from ) } ${ code( ARROWS[ edge.kind ] ) } ${ code( edge.to ) }` ) }` );
        }

        if ( tlaFiles.length ) {
            lines.push( `- **Top-level await in:** ${ tlaFiles.map( file => code( file ) ).join( ", " ) }` );
        }

        if ( otherFiles.length ) {
            lines.push( `- **Also in this group:** ${ limited( otherFiles, code ) }` );
        }

        return lines;
    }

    // properties
    get rootDir () {
        return this.#rootDir;
    }

    get filesCount () {
        return this.#filesCount;
    }

    get tlaFiles () {
        return this.#tlaFiles;
    }

    get includeDynamic () {
        return this.#includeDynamic;
    }

    get unresolved () {
        return this.#unresolved;
    }

    get errors () {
        return this.#errors;
    }

    get cycles () {
        return this.#cycles;
    }

    get hiddenSafeCount () {
        return this.#hiddenSafeCount;
    }

    get hasCycles () {
        return this.cycles.length + this.hiddenSafeCount > 0;
    }

    get hasErrors () {
        return this.cycles.some( item => item.severity === "broken" || item.severity === "entry-dependent" );
    }

    get hasWarnings () {
        return this.cycles.some( item => item.severity === "verify" );
    }

    get hasUnresolved () {
        return this.unresolved.length > 0;
    }

    get hasParseErrors () {
        return this.errors.length > 0;
    }

    get status () {
        if ( this.hasErrors ) return "error";

        if ( this.hasWarnings ) return "warning";

        if ( this.hasCycles ) return "safe";

        return "ok";
    }

    // public
    toJSON () {
        return {
            "rootDir": this.#rootDir,
            "filesCount": this.#filesCount,
            "tlaFiles": this.#tlaFiles,
            "includeDynamic": this.#includeDynamic,
            "unresolved": this.#unresolved,
            "errors": this.#errors,
            "cycles": this.#cycles,
            "hiddenSafeCount": this.#hiddenSafeCount,
        };
    }

    toString () {
        const code = CircularDependenciesReport.#code,
            dynamic = this.includeDynamic
                ? "included"
                : "not included",
            total = this.cycles.length + this.hiddenSafeCount,
            lines = [ "# Circular dependencies report", "", `- **Status:** ${ this.status }`, `- **Package root:** ${ code( this.rootDir ) }`, `- **Files scanned:** ${ this.filesCount }`, `- **Files with top-level await:** ${ this.tlaFiles.length }`, `- **Dynamic imports:** ${ dynamic }` ];

        if ( this.errors.length ) {
            lines.push( "", `## Files, that can not be parsed (${ this.errors.length })`, "" );

            for ( const error of this.errors ) {
                lines.push( `- ${ code( error.file ) }: ${ error.message }` );
            }
        }

        if ( this.unresolved.length ) {
            lines.push( "", `## Unresolved imports (${ this.unresolved.length })`, "" );

            for ( const item of this.unresolved ) {
                lines.push( `- ${ code( item.file ) }: ${ code( item.specifier ) }` );
            }
        }

        if ( !total ) {
            lines.push( "", "## Result", "", "No circular dependencies found." );
        }
        else {
            lines.push( "", "## Summary", "", `Found **${ total }** circular dependency group(s).`, "" );

            for ( const severity of SEVERITIES ) {
                const count = this.cycles.filter( item => item.severity === severity ).length + ( severity === "safe"
                    ? this.hiddenSafeCount
                    : 0 );

                if ( count ) lines.push( `- ${ SEVERITY_TITLES[ severity ] }: **${ count }**` );
            }

            let counter = 0;

            for ( const severity of SEVERITIES ) {
                const group = this.cycles.filter( item => item.severity === severity );

                if ( !group.length ) continue;

                lines.push( "", `## ${ SEVERITY_TITLES[ severity ] } (${ group.length })` );

                for ( const item of group ) {
                    lines.push( ...CircularDependenciesReport.#formatCycle( ++counter, item ) );
                }
            }

            if ( this.hiddenSafeCount ) {
                lines.push( "", `> ${ this.hiddenSafeCount } safe cycle(s) hidden, use the "all" option to show them.` );
            }

            const width = Math.max( ...Object.values( ARROWS ).map( arrow => arrow.length ) ),
                legend = [
                    [ "eager", "init-time use of the import: extends, top-level calls, static fields" ],
                    [ "lazy", "lazy import: used only inside functions, methods and instance properties, or re-exported" ],
                    [ "effect", "side-effect import: no used bindings" ],
                    [ "dynamic", "dynamic import" ],
                    [ "dynamic-init", "awaited dynamic import at init" ],
                ];

            lines.push( "", "## Legend", "" );

            for ( const [ kind, description ] of legend ) {
                lines.push( `- ${ code( ARROWS[ kind ] ) }${ "\u{A0}".repeat( width - ARROWS[ kind ].length ) } ${ description }` );
            }
        }

        return lines.join( "\n" );
    }
}

export default class CircularDependencies {
    #includeDynamic;
    #tlaOnly;
    #showAll;
    #scanDir;
    #rootDir;
    #pkg;
    #pkgExports;

    constructor ( { cwd = ".", dynamic = false, tlaOnly = false, all = false } = {} ) {
        this.#includeDynamic = dynamic;
        this.#tlaOnly = tlaOnly;
        this.#showAll = all;
        this.#scanDir = path.resolve( process.cwd(), cwd );
        this.#rootDir = CircularDependencies.#findPackageRoot( this.#scanDir );
        this.#pkg = JSON.parse( fs.readFileSync( path.join( this.#rootDir, "package.json" ), "utf8" ) );

        // package.json "exports" may be a string or a conditions object without subpath keys
        this.#pkgExports = typeof this.#pkg.exports === "string" || ( this.#pkg.exports && Object.keys( this.#pkg.exports ).every( key => !key.startsWith( "." ) ) )
            ? { ".": this.#pkg.exports }
            : this.#pkg.exports;
    }

    // static
    static get ARROWS () {
        return ARROWS;
    }

    static get SEVERITIES () {
        return SEVERITIES;
    }

    static get SEVERITY_TITLES () {
        return SEVERITY_TITLES;
    }

    static #findPackageRoot ( dir ) {
        while ( true ) {
            if ( fs.existsSync( path.join( dir, "package.json" ) ) ) return dir;

            const parent = path.dirname( dir );

            if ( parent === dir ) throw new Error( "Unable to find package.json" );

            dir = parent;
        }
    }

    static #collectFiles ( dir ) {
        const result = [];

        for ( const entry of fs.readdirSync( dir, { "withFileTypes": true } ) ) {
            if ( IGNORE.has( entry.name ) ) continue;

            const fullPath = path.join( dir, entry.name );

            if ( entry.isDirectory() ) {
                result.push( ...CircularDependencies.#collectFiles( fullPath ) );
            }
            else if ( EXTENSIONS.has( path.extname( entry.name ) ) ) {
                result.push( fullPath );
            }
        }

        return result;
    }

    static #isEager ( refPath ) {

        // re-exported imported binding is a live binding
        if ( refPath.parentPath.isExportSpecifier() ) return false;

        let child = refPath,
            parent = refPath.parentPath;

        while ( parent ) {
            const node = parent.node,

                // decorators and computed keys are evaluated, when the class or the object is created
                evaluatedNow = child.listKey === "decorators" || ( child.key === "key" && node.computed );

            if ( !evaluatedNow ) {

                // function body, parameters and default values are evaluated on call
                if ( parent.isFunction() ) return false;

                // instance property initializers are evaluated on the instance creation
                if ( INSTANCE_PROPERTIES.has( node.type ) && !node.static && child.key === "value" ) return false;
            }

            child = parent;
            parent = parent.parentPath;
        }

        return true;
    }

    static #resolveTarget ( target, star ) {

        // string
        if ( typeof target === "string" ) {

            // only targets inside the package, bare package names are external
            if ( !target.startsWith( "./" ) ) return null;

            return star == null
                ? target
                : target.replaceAll( "*", star );
        }

        // fallback array
        else if ( Array.isArray( target ) ) {
            for ( const item of target ) {
                const res = CircularDependencies.#resolveTarget( item, star );

                if ( res ) return res;
            }
        }

        // conditions
        else if ( target && typeof target === "object" ) {
            for ( const [ condition, value ] of Object.entries( target ) ) {
                if ( !CONDITIONS.has( condition ) ) continue;

                const res = CircularDependencies.#resolveTarget( value, star );

                if ( res ) return res;
            }
        }

        return null;
    }

    static #matchMap ( map, key ) {
        if ( !map ) return { "unresolved": true };

        // exact match
        if ( Object.hasOwn( map, key ) && !key.includes( "*" ) ) {
            const target = CircularDependencies.#resolveTarget( map[ key ] );

            return target
                ? { target }
                : { "external": true };
        }

        // longest prefix pattern match
        let best;

        for ( const pattern of Object.keys( map ) ) {
            const index = pattern.indexOf( "*" );

            if ( index === -1 ) continue;

            const prefix = pattern.slice( 0, index ),
                suffix = pattern.slice( index + 1 );

            if ( key.length < pattern.length || !key.startsWith( prefix ) || !key.endsWith( suffix ) ) continue;

            if ( !best || prefix.length > best.prefix.length ) {
                best = {
                    pattern,
                    prefix,
                    "star": key.slice( prefix.length, key.length - suffix.length ),
                };
            }
        }

        if ( !best ) return { "unresolved": true };

        const target = CircularDependencies.#resolveTarget( map[ best.pattern ], best.star );

        return target
            ? { target }
            : { "external": true };
    }

    static #findCycles ( graph ) {
        const indices = new Map(),
            lowlinks = new Map(),
            stack = [],
            onStack = new Set(),
            components = [];

        let counter = 0;

        function visit ( node ) {
            indices.set( node, counter );
            lowlinks.set( node, counter );
            counter++;

            stack.push( node );
            onStack.add( node );

            for ( const next of graph.get( node ).keys() ) {
                if ( !indices.has( next ) ) {
                    visit( next );

                    lowlinks.set( node, Math.min( lowlinks.get( node ), lowlinks.get( next ) ) );
                }
                else if ( onStack.has( next ) ) {
                    lowlinks.set( node, Math.min( lowlinks.get( node ), indices.get( next ) ) );
                }
            }

            if ( lowlinks.get( node ) === indices.get( node ) ) {
                const component = [];

                let item;

                do {
                    item = stack.pop();

                    onStack.delete( item );

                    component.push( item );
                } while ( item !== node );

                if ( component.length > 1 || graph.get( node ).has( node ) ) {
                    components.push( component );
                }
            }
        }

        for ( const node of graph.keys() ) {
            if ( !indices.has( node ) ) visit( node );
        }

        return components;
    }

    static #shortestPath ( graph, members, source, target ) {
        const parents = new Map( [ [ source, null ] ] ),
            queue = [ source ],
            result = [];

        while ( queue.length ) {
            const node = queue.shift();

            if ( node === target ) break;

            for ( const next of graph.get( node ).keys() ) {
                if ( !members.has( next ) || parents.has( next ) ) continue;

                parents.set( next, node );
                queue.push( next );
            }
        }

        let node = target;

        while ( node != null ) {
            result.unshift( node );

            node = parents.get( node );
        }

        return result;
    }

    static #findCyclePath ( graph, component ) {
        const members = new Set( component ),
            start = [ ...component ].sort()[ 0 ],
            parents = new Map(),
            queue = [];

        for ( const next of graph.get( start ).keys() ) {
            if ( !members.has( next ) || parents.has( next ) ) continue;

            parents.set( next, start );
            queue.push( next );
        }

        while ( queue.length ) {
            const node = queue.shift();

            if ( node === start ) break;

            for ( const next of graph.get( node ).keys() ) {
                if ( !members.has( next ) || parents.has( next ) ) continue;

                parents.set( next, node );
                queue.push( next );
            }
        }

        const cycle = [ start ];

        let node = parents.get( start );

        while ( node !== start ) {
            cycle.unshift( node );

            node = parents.get( node );
        }

        cycle.unshift( start );

        return cycle;
    }

    static #findBadEntries ( graph, members, kinds ) {
        const result = [];

        for ( const entry of [ ...members ].sort() ) {
            const finished = new Map(),
                visiting = new Set();

            const visit = node => {
                visiting.add( node );

                for ( const [ next, kind ] of graph.get( node ) ) {
                    if ( !STATIC_KINDS.has( kind ) || !members.has( next ) ) continue;

                    if ( !finished.has( next ) && !visiting.has( next ) ) visit( next );
                }

                visiting.delete( node );

                finished.set( node, finished.size );
            };

            visit( entry );

            let isBad = false;

            for ( const from of members ) {
                for ( const [ to, kind ] of graph.get( from ) ) {
                    if ( kinds.has( kind ) && members.has( to ) && finished.get( to ) > finished.get( from ) ) isBad = true;
                }
            }

            if ( isBad ) result.push( entry );
        }

        return result;
    }

    static #analyzeComponent ( graph, component ) {
        const members = new Set( component ),
            edges = [];

        let severity = "safe",
            mainEdges = null,
            badEntries = [];

        for ( const from of [ ...component ].sort() ) {
            for ( const [ to, kind ] of graph.get( from ) ) {
                if ( members.has( to ) ) edges.push( { from, to, kind } );
            }
        }

        const eagerEdges = edges.filter( edge => edge.kind === "eager" ),
            checkEdges = edges.filter( edge => CHECK_KINDS.has( edge.kind ) );

        if ( eagerEdges.length ) {
            badEntries = CircularDependencies.#findBadEntries( graph, members, new Set( [ "eager" ] ) );

            severity = badEntries.length === members.size
                ? "broken"
                : "entry-dependent";

            mainEdges = eagerEdges;
        }
        else if ( checkEdges.length ) {
            severity = "verify";

            mainEdges = checkEdges;
        }

        // the cycle is built through the first dangerous edge
        let cycle;

        if ( mainEdges ) {
            const edge = mainEdges[ 0 ];

            cycle = [ edge.from, ...CircularDependencies.#shortestPath( graph, members, edge.to, edge.from ) ];
        }
        else {
            cycle = CircularDependencies.#findCyclePath( graph, component );
        }

        return {
            component,
            severity,
            cycle,
            badEntries,
            eagerEdges,
            checkEdges,
        };
    }

    // public
    analyze () {
        const files = CircularDependencies.#collectFiles( this.#scanDir ),
            fileSet = new Set( files ),
            graph = new Map(),
            tlaFiles = new Set(),
            unresolved = [],
            errors = [];

        // graph: file -> Map( imported file -> edge kind )
        for ( const file of files ) {
            graph.set( file, new Map() );
        }

        for ( const file of files ) {
            let parsed;

            try {
                parsed = this.#analyzeFile( file );
            }
            catch ( e ) {
                errors.push( {
                    "file": this.#rel( file ),
                    "message": e.message.split( "\n", 1 )[ 0 ],
                } );

                continue;
            }

            if ( parsed.hasTla ) tlaFiles.add( file );

            for ( const item of parsed.imports ) {
                if ( !this.#includeDynamic && !STATIC_KINDS.has( item.kind ) ) continue;

                const res = this.#resolve( item.specifier, file );

                if ( res.unresolved ) {
                    unresolved.push( {
                        "file": this.#rel( file ),
                        "specifier": item.specifier,
                    } );
                }
                else if ( res.file && fileSet.has( res.file ) ) {
                    const edges = graph.get( file ),
                        current = edges.get( res.file );

                    // the strongest kind wins
                    if ( current == null || RANKS[ item.kind ] > RANKS[ current ] ) {
                        edges.set( res.file, item.kind );
                    }
                }
            }
        }

        const analyzed = CircularDependencies.#findCycles( graph )
                .filter( component => !this.#tlaOnly || component.some( file => tlaFiles.has( file ) ) )
                .map( component => CircularDependencies.#analyzeComponent( graph, component ) )
                .sort( ( a, b ) => SEVERITIES.indexOf( a.severity ) - SEVERITIES.indexOf( b.severity ) || b.component.length - a.component.length ),
            visible = this.#showAll
                ? analyzed
                : analyzed.filter( item => item.severity !== "safe" );

        return new CircularDependenciesReport( {
            "rootDir": this.#rootDir,
            "filesCount": files.length,
            "tlaFiles": [ ...tlaFiles ].map( file => this.#rel( file ) ).sort(),
            "includeDynamic": this.#includeDynamic,
            unresolved,
            errors,
            "cycles": visible.map( item => this.#formatCycle( graph, tlaFiles, item ) ),
            "hiddenSafeCount": analyzed.length - visible.length,
        } );
    }

    // private
    #rel ( file ) {
        return path.relative( this.#rootDir, file ).replaceAll( "\\", "/" );
    }

    #formatCycle ( graph, tlaFiles, item ) {
        const { component, severity, cycle, badEntries, eagerEdges, checkEdges } = item,
            formatEdge = edge => {
                return {
                    "from": this.#rel( edge.from ),
                    "to": this.#rel( edge.to ),
                    "kind": edge.kind,
                };
            };

        return {
            severity,
            "title": SEVERITY_TITLES[ severity ],
            "cycle": cycle.map( ( file, index ) => {
                return {
                    "file": this.#rel( file ),
                    "kind": index
                        ? graph.get( cycle[ index - 1 ] ).get( file )
                        : null,
                };
            } ),
            "files": [ ...component ].sort().map( file => this.#rel( file ) ),
            "otherFiles": component
                .filter( file => !cycle.includes( file ) )
                .sort()
                .map( file => this.#rel( file ) ),
            "tlaFiles": component
                .filter( file => tlaFiles.has( file ) )
                .sort()
                .map( file => this.#rel( file ) ),
            "badEntries": badEntries.map( file => this.#rel( file ) ),
            "eagerEdges": eagerEdges.map( formatEdge ),
            "checkEdges": checkEdges.map( formatEdge ),
        };
    }

    #analyzeFile ( file ) {

        // NOTE only the parser is needed here, so the presets and plugins from createConfig() are not used
        const ast = parseSync( fs.readFileSync( file, "utf8" ), {
                "filename": file,
                "configFile": false,
                "babelrc": false,
                "browserslistConfigFile": false,
                "sourceType": "module",
                "parserOpts": {
                    "plugins": [ "explicitResourceManagement" ],
                },
            } ),
            imports = [],
            declarations = new Map();

        let hasTla = false;

        traverse( ast, {
            Program ( path ) {

                // static imports and re-exports can only be at the top level, the order is the evaluation order
                for ( const node of path.node.body ) {
                    if ( node.type === "ImportDeclaration" ) {
                        const entry = {
                            "specifier": node.source.value,
                            "kind": "effect",
                        };

                        imports.push( entry );
                        declarations.set( node, entry );
                    }
                    else if ( node.type === "ExportAllDeclaration" || ( node.type === "ExportNamedDeclaration" && node.source ) ) {
                        imports.push( {
                            "specifier": node.source.value,
                            "kind": "lazy",
                        } );
                    }
                }

                // classify imports by the usage of their bindings
                for ( const binding of Object.values( path.scope.bindings ) ) {
                    if ( binding.kind !== "module" ) continue;

                    const entry = declarations.get( binding.path.parent );

                    if ( !entry ) continue;

                    if ( binding.referencePaths.some( CircularDependencies.#isEager ) ) {
                        entry.kind = "eager";
                    }
                    else if ( binding.referencePaths.length && entry.kind !== "eager" ) {
                        entry.kind = "lazy";
                    }
                }
            },

            // dynamic import( "literal" )
            CallExpression ( path ) {
                const node = path.node;

                if ( node.callee.type !== "Import" ) return;

                const arg = node.arguments[ 0 ];

                let specifier;

                if ( arg?.type === "StringLiteral" ) {
                    specifier = arg.value;
                }
                else if ( arg?.type === "TemplateLiteral" && arg.expressions.length === 0 ) {
                    specifier = arg.quasis[ 0 ].value.cooked;
                }

                if ( specifier != null ) {
                    imports.push( {
                        specifier,
                        "kind": !path.getFunctionParent() && path.parentPath.isAwaitExpression()
                            ? "dynamic-init"
                            : "dynamic",
                    } );
                }
            },

            // top-level await: await, for await, await using outside of any function
            AwaitExpression ( path ) {
                if ( !path.getFunctionParent() ) hasTla = true;
            },

            ForOfStatement ( path ) {
                if ( path.node.await && !path.getFunctionParent() ) hasTla = true;
            },

            VariableDeclaration ( path ) {
                if ( path.node.kind === "await using" && !path.getFunctionParent() ) hasTla = true;
            },
        } );

        return {
            imports,
            hasTla,
        };
    }

    #resolve ( specifier, fromFile ) {
        let res;

        // node builtin
        if ( specifier.startsWith( "node:" ) ) {
            return { "external": true };
        }

        // relative
        else if ( specifier.startsWith( "." ) ) {
            res = {
                "target": path.resolve( path.dirname( fromFile ), specifier ),
                "absolute": true,
            };
        }

        // subpath imports
        else if ( specifier.startsWith( "#" ) ) {
            res = CircularDependencies.#matchMap( this.#pkg.imports, specifier );
        }

        // package self-reference
        else if ( this.#pkg.name && ( specifier === this.#pkg.name || specifier.startsWith( this.#pkg.name + "/" ) ) ) {
            res = CircularDependencies.#matchMap( this.#pkgExports, "." + specifier.slice( this.#pkg.name.length ) );
        }

        // npm package or builtin without prefix
        else {
            return { "external": true };
        }

        if ( !res.target ) return res;

        const file = res.absolute
            ? res.target
            : path.resolve( this.#rootDir, res.target );

        // json and other non-js files are not part of the graph
        if ( !fs.existsSync( file ) ) return { "unresolved": true };

        return { file };
    }
}
