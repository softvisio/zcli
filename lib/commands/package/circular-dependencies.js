import Markdown from "#core/markdown";
import Command from "#lib/command";
import CircularDependencies from "#lib/package/circular-dependencies";

export default class extends Command {

    // static
    static cli () {
        return {
            "options": {
                "dynamic": {
                    "short": "d",
                    "description": 'Include dynamic `import( "literal" )` edges',
                    "schema": {
                        "type": "boolean",
                    },
                },
                "tla-only": {
                    "short": "t",
                    "description": "Keep only cycles, that contain modules with top-level await",
                    "schema": {
                        "type": "boolean",
                    },
                },
                "all": {
                    "short": "a",
                    "description": "Keep safe cycles too (cycles without init-time usage of imports)",
                    "schema": {
                        "type": "boolean",
                    },
                },
            },
        };
    }

    // public
    async run () {
        const pkg = this._findPackage();
        if ( !pkg ) return result( [ 500, "Unable to find git root" ] );

        const circularDependenciesReport = new CircularDependencies( {
            "cwd": pkg.rootDir,
            "dynamic": process.cli.options.dynamic,
            "tlaOnly": process.cli.options[ "tla-only" ],
            "all": process.cli.options.all,
        } ).analyze();

        const report = new Markdown( circularDependenciesReport.toString() ).toString( {
            "ansi": process.stdout,
        } );

        console.log( report );

        return result( 200 );
    }
}
