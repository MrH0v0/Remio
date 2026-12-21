// WSH JScript. Quote each argument for the Windows executable's argv parser.
function quoteArgument(value) {
    return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

var shell = new ActiveXObject("WScript.Shell");
var parts = [];
for (var i = 0; i < WScript.Arguments.length; i++) {
    parts.push(quoteArgument(WScript.Arguments.Item(i)));
}
// Run expands environment variables once. Keep percent signs in paths literal.
var env = shell.Environment("Process");
env("REMIO_DAEMON_COMMAND") = parts.join(" ");
WScript.Quit(shell.Run("%REMIO_DAEMON_COMMAND%", 0, true));
