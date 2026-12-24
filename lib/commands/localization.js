import Command from "#lib/command";

export default class LocalizationCommand extends Command {

    // static
    static cli () {
        return {
            "commands": {
                "status": {
                    "short": "s",
                    "title": "Print localizations status",
                    "module": () => new URL( "localization/status.js", import.meta.url ),
                },
                "update": {
                    "alias": "up",
                    "title": "Update localizations",
                    "module": () => new URL( "localization/update.js", import.meta.url ),
                },
                "add": {
                    "short": "a",
                    "title": "Add localization language",
                    "module": () => new URL( "localization/add.js", import.meta.url ),
                },
            },
        };
    }
}
