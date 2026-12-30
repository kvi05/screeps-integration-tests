'use strict';

// This command has to work before node_modules exists.
const { spawnSync } = require('node:child_process');

function explainBuildFailure(log) {
    let fix;
    if (/gyp ERR! find Python|Could not find any Python installation/i.test(log)) {
        fix = 'Install Python 3 and make sure node-gyp can find it. Check with python --version or python3 --version.';
    } else if (/gyp ERR! find VS|Could not find any Visual Studio installation|MSB8020|MSB8036/i.test(log)) {
        fix =
            'Install or modify Visual Studio Build Tools. Select "Desktop development with C++"\n' +
            'with MSVC and the Windows SDK. Visual Studio Code alone does not include them.';
    } else if (
        /not found: make|make: (?:g\+\+|cc|c\+\+): (?:not found|No such file)|invalid active developer path/i.test(log)
    ) {
        fix = 'Install Make and a C++ compiler (build-essential on Debian/Ubuntu, Xcode Command Line Tools on macOS).';
    } else {
        return null;
    }

    const file = log.match(/complete log of this run can be found in:\s*([^\r\n]+)/i);
    return [
        'Could not build the local Screeps server.',
        fix,
        'Reopen your terminal and run npm run setup again.',
        'See docs/GETTING-STARTED.md#requirements',
        file && `npm log: ${file[1]}`,
    ]
        .filter(Boolean)
        .join('\n');
}

if (require.main === module) {
    console.log('Installing dependencies and building the local Screeps server (npm ci)…');
    const result = spawnSync(process.execPath, [process.env.npm_execpath, 'ci'], {
        encoding: 'utf8',
        stdio: ['inherit', 'inherit', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
    });
    const log = result.stderr || '';
    const hint = result.status !== 0 && explainBuildFailure(log);
    if (hint) {
        console.error(hint);
    } else {
        process.stderr.write(log);
    }
    if (result.error) {
        console.error(result.error.message);
    }
    process.exitCode = result.status ?? 1;
    if (process.exitCode === 0) {
        try {
            require('../src/lib/runtime/engineInstallation').prepareEngineInstallation();
        } catch (error) {
            console.error(error.toString());
            process.exitCode = 1;
        }
    }
}

module.exports = { explainBuildFailure };
