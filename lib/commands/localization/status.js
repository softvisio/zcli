import ansi from "#core/ansi";
import Command from "#lib/command";

export default class extends Command {

    // static
    static cli () {
        return {
            "arguments": {
                "pattern": {
                    "description": "Filter packages using glob patterns",
                    "schema": { "type": "array", "items": { "type": "string", "format": "glob-pattern" } },
                },
            },
        };
    }

    // public
    async run () {
        var res = this._findWorkspacePackages( {
            "patterns": process.cli.arguments?.pattern,
        } );
        if ( !res.ok ) return res;

        const packages = res.data;

        let newLine;

        for ( const pkg of packages ) {
            const localizationStatus = await pkg.localization.status();

            if ( localizationStatus.data ) {
                if ( newLine ) console.log();
                newLine = true;
                console.log( `Package: ${ ansi.hl( pkg.name ) }` );

                for ( const [ poFilePath, isTranslated ] of Object.entries( localizationStatus.data ) ) {
                    console.log( isTranslated
                        ? " OK    "
                        : ansi.error( " FUZZY " ), poFilePath );
                }
            }
        }
    }
}
