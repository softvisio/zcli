import fs from "node:fs";
import File from "#core/file";
import { glob, pathExists } from "#core/fs";
import Command from "#lib/command";
import Git from "#lib/git";
import { lintFile } from "#lib/lint";
import Package from "#lib/package";
import * as utils from "#lib/utils";

export default class extends Command {

    // static
    static cli () {
        return {};
    }

    // public
    async run () {
        const git = Git.new();

        // get list of staged files
        let staged = await git.exec( [ "diff", "--cached", "--name-only", "--diff-filter=ACMR" ] );
        if ( !staged.ok ) throw result( [ 500, "Unable to get list of staged files" ] );

        // nothing to commit
        if ( !staged.data ) return;

        staged = staged.data.split( "\n" ).filter( file => file !== "" );

        staged = await glob( staged, {
            "ignoreFile": ".lintignore",
        } );

        // nothing to do
        if ( !staged.length ) return;

        // get list of modified files
        let modified = await git.exec( [ "diff", "--name-only", "--diff-filter=ACM" ] );
        if ( !modified.ok ) throw result( [ 500, "Unable to get list of modified files" ] );
        modified = Object.fromEntries(
            modified.data
                .split( "\n" )
                .filter( file => file !== "" )
                .map( file => [ file, true ] )
        );

        const report = {
                "total": 0,
                "ignored": 0,
                "processed": 0,
                "modified": 0,
                "ok": 0,
                "warnings": 0,
                "errors": 0,
            },
            table = utils.getLintReportTable( { "ansi": true } );

        let status = 200;

        const cache = {};

        for ( const filename of staged ) {
            let res;

            // get staged file content with filters applied (git-lfs, git-crypt, etc.)
            const content = await git.exec( [ "cat-file", "--filters", "--path=" + filename, ":" + filename ], {
                "encoding": "buffer",
            } );

            // git error
            if ( !content.ok ) {
                res = content;
            }

            // lint file
            else {
                res = await lintFile(
                    new File( {
                        "path": filename,
                        "sources": content.data,
                    } ),
                    {
                        "cwd": process.cwd(),
                        cache,
                    }
                );
            }

            if ( res.status > status ) status = res.status;

            report.total++;

            // file was ignored
            if ( res.status === 201 ) {
                report.ignored++;

                continue;
            }

            report.processed++;

            if ( res.status !== 201 ) {
                if ( res.status === 200 ) {
                    report.ok++;
                }
                else if ( res.ok ) {
                    report.warnings++;
                }
                else {
                    report.errors++;
                }
            }

            // file was modified
            if ( res.meta.isModified ) {
                report.modified++;

                // get mode
                const mode = await git.exec( [ "ls-files", "--format", "%(objectmode)", filename ] );
                if ( !mode.ok || !mode.data ) throw result( [ 500, "Unable to get file mode" ] );
                mode.data = mode.data.trim();

                // create git object, clean filters (git-lfs, git-crypt, etc.) are applied by git
                const hash = await git.exec( [ "hash-object", "-w", "--stdin", "--path=" + filename ], {
                    "encoding": "buffer",
                    "input": res.data,
                } );
                if ( !hash.ok || !hash.data ) throw result( [ 500, "Unable to create git object" ] );

                // update git staging index
                const res1 = await git.exec( [ "update-index", "--add", "--cacheinfo", `${ mode.data },${ hash.data.toString().trim() },${ filename }` ] );
                if ( !res1.ok ) throw result( [ 500, "Unable to update git index" ] );

                // update working tree, if file wasn't modified after add and wasn't removed
                if ( !modified[ filename ] && ( await pathExists( filename ) ) ) {
                    fs.writeFileSync( filename, res.data );
                }
            }

            // report
            table.write( { "modified": res, "status": res, "path": filename } );
        }

        table.end();

        utils.printLintReport( report );

        console.log();

        if ( status >= 300 ) {
            throw result( [ 500, "Linter reported errors in staged files. Commit terminated." ] );
        }

        // chmod
        const rootPackage = new Package( process.cwd() );
        if ( rootPackage.isPackage ) {
            for ( const pkg of [ rootPackage, ...rootPackage.subPackages ] ) {
                const res = await pkg.updateFilesMode();

                if ( !res.ok ) throw res;
            }
        }
    }
}
