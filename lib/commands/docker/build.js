import DockerBuilder from "#core/api/docker/builder";
import env from "#core/env";
import { pathExists } from "#core/fs";
import Command from "#lib/command";

export default class DcokerBuildCommand extends Command {

    // static
    static cli () {
        return {
            "options": {
                "remove": {
                    "short": "r",
                    "description": "Remove images after build and push",
                    "default": false,
                    "schema": { "type": "boolean" },
                },
                "push": {
                    "negatedShort": "P",
                    "description": "Push images",
                    "default": true,
                    "schema": { "type": "boolean" },
                },
                "yes": {
                    "short": "y",
                    "description": 'Answer `"YES"` on all questions',
                    "default": false,
                    "schema": { "type": "boolean" },
                },
                "compose-file": {
                    "short": "c",
                    "description": 'Compose files to build. Default is `"compose.yaml"`',
                    "schema": {
                        "type": "array",
                        "items": { "type": "string" },
                        "uniqueItems": true,
                    },
                },
            },
            "arguments": {
                "commit-ref": {
                    "description": 'Git commit reference to build. If not specified default tag / branch name or current commit branch name or current commit hash abbrev will be used. Use `"."` to build current working tree',
                    "schema": { "type": "string" },
                },
            },
        };
    }

    // public
    async run () {
        const gitPkg = this._findGitPackage();
        if ( !gitPkg ) return result( [ 500, "Unable to find Git root package" ] );

        const pkg = this._findPackage();

        const cliConfig = pkg.cliConfig;

        let composeFiles;

        if ( process.cli.options[ "compose-file" ] ) {
            composeFiles = process.cli.options[ "compose-file" ];
        }
        else if ( cliConfig.docker?.composeFile ) {
            composeFiles = cliConfig.docker.composeFile;
        }
        else {
            composeFiles = "compose.yaml";
        }

        if ( !Array.isArray( composeFiles ) ) composeFiles = [ composeFiles ];

        // check compose files exists
        for ( const composeFile of composeFiles ) {
            if ( !( await pathExists( pkg.rootDir + "/" + composeFile ) ) ) return result( [ 400, `Compose file "${ composeFile }" not found` ] );
        }

        // prepare env
        await env.loadUserEnv();

        for ( const composeFile of composeFiles ) {
            const abortController = new AbortController(),
                signal = abortController.signal,
                builder = new DockerBuilder( pkg.rootDir, {
                    composeFile,
                    signal,
                    "credentials": {
                        "https://index.docker.io/v1/": {
                            "username": process.env.DOCKERHUB_USERNAME,
                            "password": process.env.DOCKERHUB_TOKEN,
                        },
                        "ghcr.io": {
                            "username": process.env.GITHUB_USERNAME,
                            "password": process.env.GITHUB_TOKEN,
                        },
                    },
                    "commitRef": process.cli.arguments[ "commit-ref" ] || cliConfig.docker?.defaultTag,
                    "autoTags": cliConfig.docker?.autoTags,
                    "push": process.cli.options.push,
                    "remove": process.cli.options.remove,
                    "interactive": true,
                    "force": process.cli.options.yes,
                } );

            const res = await builder.run();

            if ( !res.ok ) return res;
        }

        return result( 200 );
    }
}
