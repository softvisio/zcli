import "#core/result";
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import Ajv from "#core/ajv";
import Git from "#core/api/git";
import Gpg from "#core/api/gpg";
import { readConfigSync } from "#core/config";
import ejs from "#core/ejs";
import env from "#core/env";
import File from "#core/file";
import { glob, pathExists } from "#core/fs";
import SemanticVersion from "#core/semantic-version";
import { extractTar } from "#core/tar";
import * as yaml from "#core/yaml";

const validateConfig = new Ajv().compileFile( import.meta.resolve( "#resources/deb/config.schema.yaml" ) );

export default class DebRepository {
    #rootDir;
    #config;
    #codenames;
    #resources;
    #git;

    constructor ( root ) {
        this.#rootDir = root;
    }

    // properties
    get rootDir () {
        return this.#rootDir;
    }

    get distsRootDir () {
        return this.#rootDir + "/dists";
    }

    get resources () {
        this.#resources ??= fileURLToPath( import.meta.resolve( "#resources/deb" ) );

        return this.#resources;
    }

    get config () {
        if ( !this.#config ) {
            this.#config = readConfigSync( this.rootDir + "/config.yaml" );
        }

        return this.#config;
    }

    get git () {
        this.#git ??= new Git( this.distsRootDir );

        return this.#git;
    }

    get repositorySlug () {
        return this.git.upstream.repositorySlug;
    }

    // public
    async checkRepository () {

        // validate config
        if ( !validateConfig( this.config ) ) {
            return result( [ 500, "Repository config is not valid: " + validateConfig.errors.toString() ] );
        }

        var res;

        // check dists
        if ( !( await pathExists( this.distsRootDir ) ) ) {
            const git = new Git( this.rootDir ),
                upstream = git.upstream;

            if ( !upstream ) return result( [ 500, "Git upstream is not valid" ] );

            res = await git.exec( [ "ls-remote", "--branches", "--refs", "--quiet", upstream.sshCloneUrl, "dists" ] );
            if ( !res.ok ) return res;

            // create "dists" branch
            if ( !res.data ) {
                res = await git.exec( [ "init", "--initial-branch", "dists", this.distsRootDir ] );
                if ( !res.ok ) return res;

                res = await git.exec( [ "commit", "--allow-empty", "-m", "build: init" ] );
                if ( !res.ok ) return res;

                res = await git.exec( [ "push", "--set-upstream", upstream.sshCloneUrl, "dists" ] );
                if ( !res.ok ) return res;
            }

            // clone "dists" branch
            else {
                res = await git.exec( [ "clone", "--single-branch", "--branch", "dists", upstream.sshCloneUrl, "dists" ] );
                if ( !res.ok ) return res;
            }
        }

        return result( 200 );
    }

    async buildPackages ( { patterns, codenames, versions } = {} ) {
        const packages = await glob( patterns, {
            "cwd": this.rootDir + "/packages",
        } );

        versions ||= [ null ];

        const res = this.#getCodenames( codenames );
        if ( !res.ok ) return res;

        codenames = res.data;

        for ( const pkg of packages ) {
            const archAll = ( await fs.promises.readFile( this.rootDir + "/packages/" + pkg, "utf8" ) ).includes( "ARCHITECTURE=all" );

            for ( const version of versions ) {
                if ( archAll ) {
                    const res = this.#spawnSync( this.resources + "/build.sh", [ pkg ], {
                        "stdio": "inherit",
                        "env": {
                            ...process.env,
                            "COMPONENT": this.config.component,
                            "MAINTAINER": this.config.maintainer,
                            "FORCE_VERSION": version || "",
                        },
                    } );
                    if ( !res.ok ) return res;
                }
                else {
                    for ( const codename of codenames ) {
                        const res = this.#spawnSync(
                            "docker",
                            [

                                //
                                "run",
                                "-i",
                                "--shm-size=1g",
                                `-v=${ this.rootDir }:/var/local`,
                                `-v=${ this.resources + "/build.sh" }:/tmp/build.sh`,
                                `--env=MAINTAINER=${ this.config.maintainer }`,
                                `--env=COMPONENT=${ this.config.component }`,
                                `--env=FORCE_VERSION=${ version || "" }`,
                                "--workdir=/var/local",
                                "--entrypoint=/tmp/build.sh",
                                `ghcr.io/${ this.repositorySlug }:${ codename }`,
                                pkg,
                            ],
                            {
                                "stdio": "inherit",
                            }
                        );

                        if ( !res.ok ) return res;
                    }
                }
            }
        }

        return result( 200 );
    }

    async update ( { deleteOutdatedPackages } = {} ) {
        let res;

        res = this.installDeps();
        if ( !res.ok ) return res;

        if ( deleteOutdatedPackages ) {
            res = await this.#deleteOutdatedPackages();
            if ( !res.ok ) return res;
        }

        for ( const codename of this.#getCodenames().data ) {
            await fs.promises.mkdir( this.rootDir + `/dists/${ codename }/${ this.config.component }/binary-all`, {
                "recursive": true,
            } );

            res = this.#spawnSync(
                "apt-ftparchive",
                [

                    //
                    "--arch=all",
                    "packages",
                    "dists",
                ],
                {
                    "stdio": "pipe",
                }
            );
            if ( !res.ok ) return res;

            await fs.promises.writeFile( this.rootDir + `/dists/${ codename }/${ this.config.component }/binary-all/Packages`, res.data.stdout );

            // make "Packages.gz"
            res = await pipeline(
                fs.createReadStream( this.rootDir + `/dists/${ codename }/${ this.config.component }/binary-all/Packages` ),
                zlib.createGzip( {
                    "level": 9,
                } ),
                fs.createWriteStream( this.rootDir + `/dists/${ codename }/${ this.config.component }/binary-all/Packages.gz` )
            )
                .then( () => result( 200 ) )
                .catch( e => result.fromError( e, { "log": false } ) );
            if ( !res.ok ) return res;

            const architectures = (
                await glob( "binary-*", {
                    "cwd": this.rootDir + `/dists/${ codename }/${ this.config.component }`,
                    "files": false,
                    "directories": true,
                } )
            )
                .map( name => name.replace( "binary-", "" ) )
                .filter( architecture => architecture !== "all" )
                .sort();

            for ( const architecture of architectures ) {
                res = this.#spawnSync(
                    "apt-ftparchive",
                    [

                        //
                        `--arch=${ architecture }`,
                        "packages",
                        `dists/${ codename }/${ this.config.component }/binary-${ architecture }`,
                    ],
                    {
                        "stdio": "pipe",
                    }
                );
                if ( !res.ok ) return res;

                await fs.promises.writeFile( this.rootDir + `/dists/${ codename }/${ this.config.component }/binary-${ architecture }/Packages`, res.data.stdout );

                // make "Packages.gz"
                res = await pipeline(
                    fs.createReadStream( this.rootDir + `/dists/${ codename }/${ this.config.component }/binary-${ architecture }/Packages` ),
                    zlib.createGzip( {
                        "level": 9,
                    } ),
                    fs.createWriteStream( this.rootDir + `/dists/${ codename }/${ this.config.component }/binary-${ architecture }/Packages.gz` )
                )
                    .then( () => result( 200 ) )
                    .catch( e => result.fromError( e, { "log": false } ) );
                if ( !res.ok ) return res;
            }

            await fs.promises.writeFile(
                this.rootDir + `/dists/${ codename }/aptftp.conf`,
                await ejs.fromFile( this.resources + "/aptftp.conf" ).then( ejs => {
                    return ejs.render( {
                        "label": this.config.label,
                        codename,
                        "components": this.config.component,
                        "architectures": [ "all", ...architectures ].join( " " ),
                    } );
                } )
            );

            // create "Release"
            res = this.#spawnSync(
                "apt-ftparchive",
                [

                    //
                    "release",
                    `-c=dists/${ codename }/aptftp.conf`,
                    `dists/${ codename }`,
                ],
                {
                    "stdio": "pipe",
                }
            );

            await fs.promises.rm( this.rootDir + `/dists/${ codename }/aptftp.conf` );

            if ( !res.ok ) return res;

            await fs.promises.writeFile( this.rootDir + `/dists/${ codename }/Release`, res.data.stdout );

            await env.loadUserEnv();

            let gpgPasswords;
            if ( process.env.GPG_PASSWORDS ) {
                gpgPasswords = JSON.parse( process.env.GPG_PASSWORDS );
            }

            const gpg = new Gpg( {
                "passwords": gpgPasswords,
            } );

            // create "Release.gpg"
            res = await gpg.detachSign(
                new File( {
                    "path": this.rootDir + `/dists/${ codename }/Release`,
                } ),
                [ this.config.gpgKeyName ],
                {
                    "armor": true,
                    "output": this.rootDir + `/dists/${ codename }/Release.gpg`,
                }
            );
            if ( !res.ok ) return res;

            // create "InRelease"
            res = await gpg.clearSign(
                new File( {
                    "path": this.rootDir + `/dists/${ codename }/Release`,
                } ),
                [ this.config.gpgKeyName ],
                {
                    "armor": true,
                    "output": this.rootDir + `/dists/${ codename }/InRelease`,
                }
            );
            if ( !res.ok ) return res;
        }

        // get first commit of the current branch
        res = await this.git.exec( [ "rev-list", "--max-parents=0", "HEAD" ] );
        if ( !res.ok ) return res;
        const firstCommit = res.data.trim();

        // reset to the first commit
        res = await this.git.exec( [ "reset", "--soft", firstCommit ] );
        if ( !res.ok ) return res;

        // add
        res = await this.git.exec( [ "add", "." ] );
        if ( !res.ok ) return res;

        // overwrite the first commit
        res = await this.git.exec( [ "commit", "--amend", "-m", "build: update distributions" ] );
        if ( !res.ok ) return res;

        // push
        res = await this.git.exec( [ "push", "--force", "--all" ] );
        if ( !res.ok ) return res;

        // git garbage collection
        res = await this.#collectGarbage();
        if ( !res.ok ) return res;

        return result( 200 );
    }

    async buildImages ( { codenames } = {} ) {
        var res;

        res = this.#getCodenames( codenames );
        if ( !res.ok ) return res;

        codenames = res.data;

        for ( const codename of codenames ) {
            const image = `ghcr.io/${ this.repositorySlug }:${ codename }`;

            res = this.#spawnSync(
                "docker",
                [

                    //
                    "build",
                    `--tag=${ image }`,
                    `--build-arg=FROM=ubuntu:${ codename }`,
                    "--pull",
                    "--no-cache",
                    "--shm-size=1g",
                    `--label=org.opencontainers.image.source=${ this.git.upstream.homeUrl }`,
                    `--label=org.opencontainers.image.description=ubuntu:${ codename }`,
                    ".",
                ],
                {
                    "stdio": "inherit",
                    "cwd": this.rootDir + "/images",
                }
            );
            if ( !res.ok ) return res;

            res = this.#spawnSync(
                "docker",
                [

                    //
                    "push",
                    image,
                ],
                {
                    "stdio": "inherit",
                }
            );
            if ( !res.ok ) return res;
        }

        return result( 200 );
    }

    installDeps () {
        return this.#spawnSync( "apt-get", [

            //
            "install",
            "-y",
            "apt-utils",
            "git-filter-repo",
        ] );
    }

    // private
    #getCodenames ( codenames ) {
        this.#codenames ??= new Set( this.config.codenames.map( codename => codename + "" ) );

        if ( !codenames ) {
            return result( 200, [ ...this.#codenames ] );
        }
        else {
            for ( const codename of codenames ) {
                if ( !this.#codenames.has( codename + "" ) ) return result( [ 400, `Codename "${ codename }" is not supported` ] );
            }

            return result( 200, codenames );
        }
    }

    #spawnSync ( command, args, options = {} ) {
        options = {
            "stdio": "ignore",
            "cwd": this.rootDir,
            ...options,
        };

        const res = childProcess.spawnSync( command, args, options );

        if ( res.status === 0 ) {
            return result( 200, res );
        }
        else {
            return result( [ 500, "Command faiuled: " + [ command, ...args ].join( " " ) ], res );
        }
    }

    async #collectGarbage () {
        var res;

        res = await this.git.exec( [ "reflog", "expire", "--expire-unreachable=now", "--all" ] );
        if ( !res.ok ) return res;

        res = await this.git.exec( [ "gc", "--prune=now", "--aggressive" ] );
        if ( !res.ok ) return res;

        return result( 200 );
    }

    async #deleteOutdatedPackages () {
        const files = await glob( "**/*.deb", {
            "cwd": this.distsRootDir,
        } );

        const packages = {};

        for ( const file of files ) {
            const res = await this.#getDistInfo( file );
            if ( !res.ok ) return res;

            const dist = res.data;

            packages[ dist.id ] ||= [];

            packages[ dist.id ].push( dist );
        }

        for ( let dists of Object.values( packages ) ) {
            if ( dists.length === 1 ) continue;

            // sort dists
            dists = dists.sort( ( a, b ) => a.epoch - b.epoch || SemanticVersion.compare( a.version, b.version ) || a.revision - b.revision );

            // keep latest dist
            dists.pop();

            // remove old dists
            for ( const dist of dists ) {
                console.log( "Remove package:", dist.file );

                await fs.promises.rm( this.distsRootDir + "/" + dist.file );
            }
        }

        return result( 200 );
    }

    async #getDistInfo ( file ) {
        const res = this.#spawnSync( "ar", [ "p", this.distsRootDir + "/" + file, "control.tar.gz" ], { "stdio": "pipe" } );
        if ( !res.ok ) return res;

        for await ( const entry of await extractTar( res.data.stdout ) ) {
            if ( entry.path !== "./control" ) continue;

            const control = yaml.fromYaml( await entry.text() ),
                match = control.Version.match( /^(?:(\d+):)?([\d.]+)(?:-(\d+))?$/v );

            if ( !match ) {
                return result( [ 500, `Unable to parse dist version: ${ control.Version }` ] );
            }
            else {
                const dist = {
                    "id": path.dirname( file ) + "/" + control.Package + "-" + control.Architecture,
                    file,
                    "name": control.Package,
                    "epoch": match[ 1 ]
                        ? +match[ 1 ]
                        : 0,
                    "version": match[ 2 ],
                    "revision": match[ 3 ]
                        ? +match[ 3 ]
                        : 0,
                    "arch": control.Architecture,
                };

                return result( 200, dist );
            }
        }

        return result( [ 500, "Control file not found" ] );
    }
}
