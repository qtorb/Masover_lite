import fs from "node:fs";
fs.cpSync("scripts", "build/scripts", { recursive: true });
