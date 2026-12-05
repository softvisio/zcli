import fs from "node:fs";
import Git from "../git.js";

export default class Wiki {
    #rootPackage;
    #git;

    constructor ( rootPackage ) {
        this.#rootPackage = rootPackage;
    }

    get rootPackage () {
        return this.#rootPackage;
    }

    get rootDir () {
        return this.rootPackage.rootDir + "/wiki";
    }

    get isExists () {
        return fs.existsSync( this.rootDir );
    }

    get git () {
        if ( !this.#git ) {
            this.#git = new Git( this.rootDir );
        }

        return this.#git;
    }
}
