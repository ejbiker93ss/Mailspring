import * as Actions from '../../src/flux/actions';
import { Message } from '../../src/flux/models/message';
import { SendDraftTask } from '../../src/flux/tasks/send-draft-task';

describe('SendDraftTask SmarterMail errors', function () {
  const failureFor = (key: string, debuginfo: string) => {
    const failed = spyOn(Actions, 'draftDeliveryFailed');
    const draft = new Message({ accountId: 'a', headerMessageId: 'draft@example.invalid' });
    new SendDraftTask({ draft }).onError({ key, debuginfo });
    return failed.mostRecentCall.args[0];
  };

  it('says nothing was sent when the server could not be reached', () => {
    const { errorMessage, errorDetail } = failureFor('smartermail-send-offline', 'Timeout');
    expect(errorMessage).toContain('could not reach');
    expect(errorDetail).toContain('was not sent');
  });

  it('asks the user to check Sent when delivery is unconfirmed', () => {
    const { errorDetail } = failureFor('smartermail-send-unconfirmed', '');
    expect(errorDetail).toContain('Check your Sent folder');
  });

  it('describes other failures without raw JSON', () => {
    const { errorMessage, errorDetail } = failureFor(
      'smartermail-missing-attachment',
      'An attachment is unavailable; no email was sent.'
    );
    expect(errorMessage).toBe('SmarterMail did not send this message.');
    expect(errorDetail).toContain('An attachment is unavailable');
    expect(errorDetail).not.toContain('{');
  });
});
