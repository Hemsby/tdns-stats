// Tests for backend/src/deps.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { removeOldModules, requiredNodeMajor } = require('../src/deps');

function tempInstall(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdns-deps-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'backend/node_modules/express'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules/express'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'backend/package-lock.json'), '{}');
    return dir;
}

test.describe('backend/src/deps.js', () => {
    test.it('removes the packages from the old backend folder and keeps the ones in the root', t => {
        const dir = tempInstall(t);

        removeOldModules(dir);

        assert.equal(fs.existsSync(path.join(dir, 'backend/node_modules')), false);
        assert.equal(fs.existsSync(path.join(dir, 'backend/package-lock.json')), false);
        assert.equal(fs.existsSync(path.join(dir, 'node_modules/express')), true);

        // Nothing left to remove is not an error.
        removeOldModules(dir);
    });

    test.it('leaves the backend folder alone while it still has its own package file', t => {
        const dir = tempInstall(t);
        fs.writeFileSync(path.join(dir, 'backend/package.json'), '{}');

        removeOldModules(dir);

        assert.equal(fs.existsSync(path.join(dir, 'backend/node_modules')), true);
    });

    test.it('reads the required Node.js version, and the project states one', () => {
        assert.equal(requiredNodeMajor({ engines: { node: '>=22' } }), 22);
        assert.equal(requiredNodeMajor({}), 0);
        assert.ok(requiredNodeMajor(require('../../package.json')) > 0);
    });
});
