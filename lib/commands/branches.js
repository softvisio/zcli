import ansi from "#core/ansi";
import Table from "#core/text/table";
import Command from "#lib/command";
import { CURRENT_BRANCH_SYMBOL, LAST_RELEASE_SYMBOL, PULL_SYMBOL, PUSH_SYMBOL } from "#lib/symbols";

export default class StatusCommand extends Command {

    // static
    static cli () {
        return {};
    }

    // public
    async run () {
        const pkg = this._findGitRoot();
        if ( !pkg ) return result( [ 500, "Unable to find git root" ] );

        const res = await pkg.git.getStatus( {
            "branchStatus": true,
        } );
        if ( !res.ok ) return res;

        const status = res.data;

        console.log( "Branch status:" );
        console.log( await this.#createBranchStatus( pkg, status ) );
    }

    // private
    async #createBranchStatus ( pkg, status ) {
        const table = new Table( {
            "ansi": true,
            "width": 90,
            "columns": {
                "branchName": {
                    "title": ansi.header( "BRANCH NAME" ),
                    "headerAlign": "center",
                    "headerValign": "end",
                    "format": branch => {
                        return `${ status.head.branch === branch
                            ? CURRENT_BRANCH_SYMBOL
                            : "  " } ${ branch }`;
                    },
                },
                "syncStatus": {
                    "title": ansi.header( "SYNC STATUS" ),
                    "headerAlign": "center",
                    "headerValign": "end",
                    "width": 13,
                    "align": "end",
                    "format": status => {
                        if ( status.upstream ) {
                            if ( status.synchronized ) {
                                return " - ";
                            }
                            else {
                                const text = [];

                                if ( status.behind ) {
                                    text.push( `${ PULL_SYMBOL }pull:` + ansi.error( ` ${ status.behind } ` ) );
                                }

                                if ( status.ahead ) {
                                    text.push( `${ PUSH_SYMBOL }push:` + ansi.error( ` ${ status.ahead } ` ) );
                                }

                                return text.join( "\n" );
                            }
                        }
                        else {
                            return ansi.dim( " NOT TRACKED " );
                        }
                    },
                },
                "previousRelease": {
                    "title": ansi.header( "PREVIOUS\nRELEASE" ),
                    "headerAlign": "center",
                    "headerValign": "end",
                    "width": 25,
                    "align": "end",
                    "format": status => {
                        if ( pkg.isReleaseEnabled ) {
                            if ( status.previousRelease ) {
                                return `${ status.previousRelease.versionString }${ status.releases.lastRelease.eq( status.previousRelease )
                                    ? ` ${ LAST_RELEASE_SYMBOL }`
                                    : "   " }`;
                            }
                            else {
                                return " -    ";
                            }
                        }
                        else {
                            return ansi.dim( " DISABLED " );
                        }
                    },
                },
                "unreleasedCommits": {
                    "title": ansi.header( "UNRELEASED\nCOMMITS" ),
                    "headerAlign": "center",
                    "headerValign": "end",
                    "width": 12,
                    "align": "end",
                    "format": status => {
                        if ( pkg.isReleaseEnabled ) {
                            if ( status.previousReleaseDistance ) {
                                return ansi.error( ` ${ status.previousReleaseDistance } ` );
                            }
                            else {
                                return " - ";
                            }
                        }
                        else {
                            return ansi.dim( " DISABLED " );
                        }
                    },
                },
            },
        } );

        await Promise.all(
            Object.keys( status.branchStatus ).map( branchName => {
                return pkg.git
                    .getPreviousRelease( {
                        "commitRef": branchName,
                    } )
                    .then( res => {
                        status.branchStatus[ branchName ].previousRelease = res;

                        return res;
                    } );
            } )
        );

        for ( const branchName of Object.keys( status.branchStatus ).sort( pkg.git.compareBranches ) ) {
            const res = status.branchStatus[ branchName ].previousRelease;
            if ( !res.ok ) throw res;
            const previousRelease = res.data;

            table.write( {
                branchName,
                "syncStatus": status.branchStatus[ branchName ],
                "previousRelease": previousRelease,
                "unreleasedCommits": previousRelease,
            } );
        }

        table.end();

        return `${ table.content.trim() }
${ CURRENT_BRANCH_SYMBOL } - current branch
${ LAST_RELEASE_SYMBOL } - last release
`.trim();
    }
}
