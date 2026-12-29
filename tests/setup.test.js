'use strict';

const { explainBuildFailure } = require('../scripts/setup');

describe('checkout setup diagnostics', () => {
    test('explains a nested Windows build failure and preserves the npm log path', () => {
        const output = explainBuildFailure(
            [
                'npm error npm error gyp ERR! stack Error: Could not find any Visual Studio installation to use',
                'npm error npm error gyp ERR! stack at VisualStudioFinder.fail (...)',
                'npm error A complete log of this run can be found in: C:\\Users\\Test User\\npm.log',
            ].join('\r\n'),
        );
        expect(output).toContain('Desktop development with C++');
        expect(output).toContain('npm run setup');
        expect(output).toContain('C:\\Users\\Test User\\npm.log');
        expect(output).not.toContain('VisualStudioFinder.fail');
    });

    test.each([
        ['gyp ERR! find Python', 'Python 3'],
        ['gyp ERR! stack Error: not found: make', 'build-essential'],
        ['xcrun: error: invalid active developer path', 'Xcode'],
    ])('suggests a fix for %s', (message, expected) => {
        expect(explainBuildFailure(message)).toContain(expected);
    });

    test.each(['ECONNRESET', 'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE', 'gyp ERR! build error', 'npm error code 1'])(
        'leaves unrelated output unchanged for %s',
        (message) => {
            expect(explainBuildFailure(message)).toBeNull();
        },
    );
});
