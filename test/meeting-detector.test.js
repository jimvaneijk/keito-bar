const test = require('node:test');
const assert = require('node:assert');
const { MeetingDetector } = require('../src/meeting-detector');

test('turning detection off during a call ends the call, so idle detection works again', () => {
    const detector = new MeetingDetector({ helperPath: '', startDelayMs: () => 60_000 });
    detector.updateInputProcesses([{ bundleId: 'us.zoom.xos' }]);
    assert.equal(detector.inCall, true);
    detector.stop();
    assert.equal(detector.inCall, false);
});
