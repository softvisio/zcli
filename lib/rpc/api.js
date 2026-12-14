import Api from "#core/api";
import { tryConnect } from "#core/net";
import { apiPort, hostname } from "./constants.js";

export default class ApiClient extends Api {
    constructor () {
        super( `ws://${ hostname }:${ apiPort }/` );
    }

    // static
    static async tryConnect () {
        return tryConnect( {
            "host": hostname,
            "port": apiPort,
        } );
    }
}
