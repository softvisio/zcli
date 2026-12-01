import ansi from "#core/ansi";
import Table from "#core/text/table";
import Command from "#lib/command";
import { LAST_RELEASE_SYMBOL, PRIVATE_PACKAGE_SYMBOL } from "#lib/symbols";

export default class LsCommand extends Command {

    // static
    static cli () {
        return {
            "description": "By default it shows `dirty` packages only. You can specify additional filters using command line options.",
            "options": {
                "dirty": {
                    "short": "d",
                    "description": "Show diery packages",
                    "schema": { "type": "boolean" },
                },
                "unpushed": {
                    "short": "p",
                    "description": "Show unpushed packages",
                    "schema": { "type": "boolean" },
                },
                "unreleased": {
                    "short": "u",
                    "description": "Show unreleased packages",
                    "schema": { "type": "boolean" },
                },
                "all-filters": {
                    "short": "f",
                    "description": "Show dirty, unpushed, and unreleased packages",
                    "schema": { "type": "boolean" },
                },
                "all": {
                    "short": "a",
                    "description": "Show all packages",
                    "schema": { "type": "boolean" },
                },
            },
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
        let res = this._findWorkspacePackages( {
            "git": true,
            "package": false,
            "patterns": process.cli.arguments?.pattern,
        } );
        if ( !res.ok ) return res;

        const packages = res.data,
            options = {
                "dirty": false,
                "unpushed": false,
                "unreleased": false,
            };

        // no filters
        if ( process.cli.options.all ) {
            options.dirty = false;
            options.unpushed = false;
            options.unreleased = false;
        }

        // all filters
        else if ( process.cli.options[ "all-filters" ] ) {
            options.dirty = true;
            options.unpushed = true;
            options.unreleased = true;
        }

        // custom filters
        else if ( process.cli.options.dirty || process.cli.options.unpushed || process.cli.options.unreleased ) {
            if ( process.cli.options.dirty ) {
                options.dirty = true;
            }

            if ( process.cli.options.unpushed ) {
                options.unpushed = true;
            }

            if ( process.cli.options.unreleased ) {
                options.unreleased = true;
            }
        }

        // default
        else {
            options.dirty = true;
        }

        const hasFilters = options.dirty || options.unpushed || options.unreleased;

        const table = new Table( {
            "columns": {
                "packageName": {
                    "title": ansi.hl( "PACKAGE NAME" ),
                    "headerAlign": "center",
                    "headerValign": "end",
                },
                "branchName": {
                    "title": ansi.hl( "BRANCH NAME" ),
                    "width": 21,
                    "headerAlign": "center",
                    "headerValign": "end",
                },
                "previousRelease": {
                    "title": ansi.hl( "PREVIOUS\nRELEASE" ),
                    "width": 25,
                    "align": "end",
                    "headerAlign": "center",
                },
                "dirty": {
                    "title": ansi.hl( "DIRTY\nSTATUS" ),
                    "width": 8,
                    "align": "end",
                    "headerAlign": "center",
                    "format": value => {
                        return value
                            ? ansi.error( " DIRTY " )
                            : "- ";
                    },
                },
                "pushed": {
                    "title": ansi.hl( "PUSH\nSTATUS" ),
                    "width": 8,
                    "align": "end",
                    "headerAlign": "center",
                },
                "unreleasedCommits": {
                    "title": ansi.hl( "UNRELEASED\nCOMMITS" ),
                    "width": 12,
                    "align": "end",
                    "headerAlign": "center",
                },
            },
        } ).pipe( process.stdout );

        for ( const pkg of packages ) {
            const git = pkg.git;

            res = await git.getStatus( {
                "branchStatus": true,
            } );
            if ( !res.ok ) {

                // repo has no commits
                if ( res.status === 404 ) {
                    continue;
                }

                // git error
                else {
                    return result( res );
                }
            }
            const status = res.data,
                currentBranchPushStatus = status.branchStatus[ status.head.branch ]?.ahead
                    ? `${ status.branchStatus[ status.head.branch ].ahead }`
                    : null,
                isDirty = status.isDirty,
                isPushed = !currentBranchPushStatus,
                isUnreleased = ( status.previousReleaseDistance || ( !status.head.branch && status.head.abbrev ) ) && pkg.isReleaseEnabled;

            // has filteers
            FILTERS: if ( hasFilters ) {

                // dirty filter
                if ( options.dirty && isDirty ) break FILTERS;

                // unpushed filter
                if ( options.unpushed && !isPushed ) break FILTERS;

                // unreleased filter
                if ( options.unreleased && isUnreleased ) break FILTERS;

                continue;
            }

            table.write( {
                "packageName": ( pkg.isPrivate
                    ? PRIVATE_PACKAGE_SYMBOL
                    : "  " ) + " " + this.#prepareName( pkg ),
                "branchName": status.head.branch
                    ? ( status.head.branch === "main"
                        ? ` ${ status.head.branch } `
                        : ansi.warn( ` ${ status.head.branch } ` ) )
                    : ansi.error( ` ${ status.head.abbrev } ` ),
                "previousRelease": this.#formatVersion( status.previousRelease, pkg.isReleaseEnabled ) + ( pkg.isReleaseEnabled && status.previousRelease && status.releases?.lastRelease.eq( status.previousRelease )
                    ? ` ${ LAST_RELEASE_SYMBOL }`
                    : "   " ),
                "dirty": status.isDirty,
                "pushed": currentBranchPushStatus
                    ? ansi.error( ` ${ currentBranchPushStatus } ` )
                    : " - ",
                "unreleasedCommits": pkg.isReleaseEnabled
                    ? ( status.previousReleaseDistance
                        ? ansi.error( ` ${ status.previousReleaseDistance } ` )
                        : " - " )
                    : ansi.dim( " DISABLED " ),
            } );
        }

        table.end();

        if ( table.hasContent ) {
            console.log(
                `
${ PRIVATE_PACKAGE_SYMBOL } - private package
${ LAST_RELEASE_SYMBOL } - last release
`.trim()
            );
        }
    }

    // private
    #prepareName ( pkg ) {
        const [ owner, name ] = pkg.workspaceSlug.split( "/", 2 );

        return ansi.dim( owner + "/" ) + ansi.hl( name );
    }

    #formatVersion ( version, isReleaseEnabled ) {
        if ( !isReleaseEnabled ) {
            return ansi.dim( " DISABLED " );
        }
        else if ( !version ) {
            return " - ";
        }
        else if ( version.isPreRelease ) {
            return ansi.warn( ` ${ version.versionString } ` );
        }
        else {
            return ` ${ version.versionString } `;
        }
    }
}
