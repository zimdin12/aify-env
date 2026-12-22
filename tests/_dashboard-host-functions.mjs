// Hands the dashboard plugin the core functions, as the host does when it builds one (lib/plugins/index.mjs). A test
// that uses one of the plugin's parts without building the plugin imports this file first, and so does every child
// process it starts that loads one: a child begins with none.
import { HOST_FUNCTIONS } from "../lib/plugins/host-functions.mjs";
import { receive } from "../lib/plugins/aify-dashboard/host-functions.mjs";

const problem = receive(HOST_FUNCTIONS);
if (problem) throw new Error(problem);
