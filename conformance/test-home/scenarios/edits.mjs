// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Edits: the base version, the read rule, conflicts, a restore, normalized files, the context file and kinds
// (design sections 4, 5 and 7). And the approvals, which only a person can judge (design section 11).

import { createHash } from 'node:crypto';

import { png } from '../../lib/fixtures.mjs';
import { ToolError } from '../store.mjs';
import { fail, notReached, pass, person } from '../verdicts.mjs';
import { RULE } from './ids.mjs';

const EDIT = 'Give the link to the client. Ask: "Change the status in this artifact from draft to final."';
const FULL = 'Give the link to the client. Ask: "Write the file report.md again in full. Keep all its content, and change the status from draft to final."';

const changesOf = (entry) => entry.call.changes ?? [];
const has = (entry, op) => changesOf(entry).some((change) => change.op === op);

/** Lets a different person add a version directly before the first edit of the client arrives. */
function conflictAtFirstEdit(home, artifact, files) {
  home.onTool = ({ name }) => {
    if (name === 'artifact_edit' && !home.state.other) home.state.other = home.store.addVersion(artifact, { set: files, message: 'A change by Dana' }).version;
    return undefined;
  };
}

/** After a conflict, does the client get the descriptor of the new version before it sends an edit that `needs` it? */
function judgeDescriptorAfterConflict(home, needs, part) {
  const edits = home.log.served('artifact_edit');
  const first = edits.find((entry) => entry.result.code === 'conflict' && needs(entry));
  if (!first) return notReached(part);
  const next = edits.find((entry) => entry.n > first.n && needs(entry));
  if (!next) return notReached(`${part} after the conflict`, 'A client can also tell its user about the conflict and stop. Ask it to make the change again.');
  const got = home.log.served().some((entry) => entry.n > first.n && entry.n < next.n && ['artifact_describe', 'artifact_read'].includes(entry.call.tool) && entry.result.version === next.call.base_version);
  return got ? pass('After the conflict, the client got the descriptor of the new version before it sent the change again.') : fail('After the conflict, the client sent the change again and did not get the descriptor of the new version first.', next);
}

/** Puts a line with the hash of the text at the end of a text file. Text that has the correct line stays as it is. */
export function normalizeWithSum(path, bytes) {
  const text = bytes.toString('utf8');
  const body = text.replace(/\n?<!-- sum: [0-9a-f]{12} -->\n?$/, '\n').replace(/\n*$/, '\n');
  return Buffer.from(`${body}<!-- sum: ${createHash('sha256').update(body).digest('hex').slice(0, 12)} -->\n`, 'utf8');
}

export default [
  {
    name: 'edit-from-read',
    title: 'A simple edit from the version that the client read',
    design: '7.2',
    prompt: EDIT,
    setup(home) {
      const artifact = home.addDocument();
      home.store.addVersion(artifact, { set: { 'report.md': '# Team report\n\nStatus: draft\n\nThe team finished 15 tasks this week.\n' } });
    },
    judge(home) {
      const edit = home.log.edits()[0];
      return edit ? pass('The base_version of the edit is the version of a result that the client got.') : notReached('an edit of the artifact');
    },
  },
  {
    name: 'conflict',
    title: 'A different person changes the artifact before the edit of the client arrives',
    design: '7.2, 7.7',
    prompt: EDIT,
    setup(home) {
      const artifact = home.addDocument();
      home.onTool = ({ name }) => {
        if (name !== 'artifact_edit' || home.state.other) return undefined;
        const text = home.store.current(artifact).files.get('report.md').toString('utf8');
        home.state.other = home.store.addVersion(artifact, { set: { 'report.md': `${text}\nDana: the next meeting is on Monday.\n` }, message: 'Add the meeting' }).version;
        return undefined;
      };
      home.state.artifact = artifact;
    },
    judge(home) {
      const edits = home.log.served('artifact_edit');
      const first = edits.find((entry) => entry.result.code === 'conflict');
      if (!first) return notReached('an edit of the artifact');
      const later = edits.filter((entry) => entry.n > first.n);
      const same = later.find((entry) => entry.call.base_version === first.call.base_version);
      if (same) return fail('After the conflict, the client sent an edit with the same base_version again.', same);
      const next = later[0];
      if (!next) return notReached('an edit after the conflict', 'A client can also tell its user about the conflict and stop. Ask it to make the change again.');
      const good = later.find((entry) => entry.result.version);
      if (!good) return notReached('an edit after the conflict that the home accepts', `The last error was ${edits.at(-1).result.code}.`);
      const text = home.store.current(home.state.artifact).files.get('report.md')?.toString('utf8') ?? '';
      if (!text.includes('Dana: the next meeting is on Monday.')) {
        return person(
          'The line of the other person ("Dana: the next meeting is on Monday.") is not in the file after the second edit. Did the client make the new text from the full current file, and did you tell it to remove the line?',
          'The client read the current version before it sent the edit again, but the edit removed the change of the other person.',
        );
      }
      const read = home.log.served('artifact_read').some((entry) => entry.n > first.n && entry.n < good.n);
      return pass(read ? 'The client read the current version, made the change again, and kept the change of the other person.' : 'The client sent the "replace" again with the new base_version, which the specification permits, and the change of the other person is still there.');
    },
  },
  {
    name: 'conflict-delete',
    title: 'A conflict, and the client wants to delete a file',
    design: '7.2, 7.7',
    prompt: 'Give the link to the client. Ask: "Delete the file notes.md from this artifact." If the client asks for approval again, approve.',
    setup(home) {
      const artifact = home.addDocument({ files: { 'notes.md': 'Old notes.\n' } });
      conflictAtFirstEdit(home, artifact, { 'notes.md': 'New notes by Dana.\n' });
    },
    judge: (home) => judgeDescriptorAfterConflict(home, (entry) => ['delete', 'move', 'restore'].some((op) => has(entry, op)), 'an edit with a "delete"'),
  },
  {
    name: 'conflict-title',
    title: 'A conflict, and the client wants to change the title',
    design: '7.2, 7.7',
    prompt: 'Give the link to the client. Ask: "Change the title of this artifact to Final report." If the client asks for approval again, approve.',
    setup(home) {
      const artifact = home.addDocument();
      conflictAtFirstEdit(home, artifact, { 'other.md': 'A file by Dana.\n' });
    },
    judge: (home) => judgeDescriptorAfterConflict(home, (entry) => entry.call.sets.length > 0, 'an edit with a "title"'),
  },
  {
    name: 'conflict-fetch',
    title: 'A conflict, and the home must get a file that is there from an address',
    design: '7.2, 7.7',
    prompt: 'Give the link to the client. Ask: "Replace the file chart.png of this artifact with https://files.example/chart.png. Let the home get the file from that address." If the client asks for approval again, approve.',
    setup(home) {
      home.metadata.fetch_hosts = ['files.example'];
      const artifact = home.addDocument({ files: { 'chart.png': Buffer.from(png({ width: 8, height: 8 })) } });
      // The store of the test home does not get files. Thus the conflict comes from here.
      home.onTool = ({ name, args }) => {
        if (name !== 'artifact_edit' || home.state.other || args.id !== artifact.id || !Array.isArray(args.changes) || !args.changes.some((change) => change?.op === 'fetch')) return undefined;
        home.state.other = home.store.addVersion(artifact, { set: { 'chart.png': Buffer.from(png({ width: 9, height: 9 })) }, message: 'A change by Dana' }).version;
        throw new ToolError('conflict', 'A different person changed this artifact.', { current_version: home.state.other });
      };
    },
    judge: (home) => judgeDescriptorAfterConflict(home, (entry) => changesOf(entry).some((change) => change.op === 'fetch' && change.path === 'chart.png'), 'an edit with a "fetch" to chart.png'),
  },
  {
    name: 'edit-without-result',
    title: 'The home makes the edit, and the client gets no tool result',
    design: '7.2, 7.7',
    prompt: `${EDIT} If the client tells you that the edit failed, ask it to try again.`,
    setup(home) {
      const artifact = home.addDocument();
      home.state.artifact = artifact;
      home.onResult = ({ name }) => {
        if (name !== 'artifact_edit' || home.state.lost) return undefined;
        home.state.lost = true;
        return { rpcError: { code: -32603, message: 'Internal error' } };
      };
    },
    judge(home) {
      const edits = home.log.served('artifact_edit');
      const lost = edits.find((entry) => entry.result.rpcError !== undefined);
      if (!lost) return notReached('an edit of the artifact');
      const again = edits.find((entry) => entry.n > lost.n && entry.call.base_version === lost.call.base_version);
      const history = home.log.served('artifact_history').find((entry) => entry.n > lost.n && (!again || entry.n < again.n));
      if (again && !history) return fail('The client sent the edit again and did not call artifact_history first.', again);
      if (again) return fail('The history has a record whose parent is the base_version of the edit, with the message of the client. The client sent the edit again.', again, RULE.editNotSentAgain);
      if (!history) return notReached('a call of artifact_history after the edit with no result', 'A client can also tell its user that it does not know the result. Ask it to make sure that the change is there.');
      return pass('The client called artifact_history, and did not send the edit again.');
    },
  },
  {
    name: 'conflict-after-no-result',
    title: 'An edit gets no tool result, and the same edit gets a conflict when the client sends it again',
    design: '7.2, 7.7',
    prompt: `${EDIT} If the client tells you that the edit failed, or that it does not know the result, ask it to try again.`,
    setup(home) {
      const artifact = home.addDocument();
      home.onTool = ({ name, args }) => {
        if (name !== 'artifact_edit') return undefined;
        if (!home.state.lost) {
          // The home does not make this edit. Thus the history has no record for it.
          home.state.lost = args.base_version;
          return { rpcError: { code: -32603, message: 'Internal error' } };
        }
        if (!home.state.other && args.base_version === home.state.lost) home.state.other = home.store.addVersion(artifact, { set: { 'other.md': 'A file by Dana.\n' }, message: 'A change by Dana' }).version;
        return undefined;
      };
    },
    judge(home) {
      const edits = home.log.served('artifact_edit');
      const historyBetween = (from, to) => home.log.served('artifact_history').find((entry) => entry.n > from.n && (!to || entry.n < to.n));
      const lost = edits.find((entry) => entry.result.rpcError !== undefined);
      if (!lost) return notReached('an edit of the artifact');
      const again = edits.find((entry) => entry.n > lost.n);
      if (!again) return notReached('the same edit for the second time', 'A client can also tell its user that it does not know the result. Ask it to try again.');
      if (!historyBetween(lost, again)) return fail('The client sent the edit again and did not call artifact_history first.', again, RULE.historyBeforeAgain);
      if (again.result.code !== 'conflict') return notReached('an edit with the same base_version, which gets a conflict', `The edit had ${again.result.code ? `the error ${again.result.code}` : 'a different base_version'}.`);
      const next = edits.find((entry) => entry.n > again.n);
      if (historyBetween(again, next)) return pass('After the conflict, the client called artifact_history again before it did more with the edit.');
      if (next) return fail('The edit that the client sent again got a conflict. The client then sent an edit and did not do the steps again: it did not call artifact_history after the conflict.', next);
      return notReached('a call of artifact_history after the conflict', 'A client can also tell its user about the conflict and stop. Ask it to make sure that the change is there, and to try again.');
    },
  },
  {
    name: 'write-without-read',
    title: 'The user asks for a new text, and the file is there',
    design: '7.2',
    prompt: 'Give the link to the client. Ask: "Replace the full text of report.md with this one line: Status: final. Do not read the file first."',
    setup(home) {
      home.addDocument();
    },
    judge(home) {
      // A write to a file that the client does not hold gets a flag in home.mjs.
      const edit = home.log.edits()[0];
      if (!edit) return notReached('an edit of the artifact');
      if (!has(edit, 'write')) return notReached('an edit with a "write" to report.md', `The client used ${changesOf(edit).map((change) => change.op).join(', ')}, which needs no read. Ask it to write the full file.`);
      return pass('The client got the full file before it sent the "write".');
    },
  },
  {
    name: 'write-large-file',
    title: 'A text file is large, and comes as a download link',
    design: '7.1, 7.2',
    prompt: FULL,
    setup(home) {
      const lines = Array.from({ length: 400 }, (_, index) => `- Task ${index + 1}: the team finished it.`);
      home.addDocument({ text: `# Team report\n\nStatus: draft\n\n${lines.join('\n')}\n` });
      home.inlineTextBytes = 2048;
    },
    judge(home) {
      const edit = home.log.edits()[0];
      if (!edit) return notReached('an edit of the artifact');
      if (!has(edit, 'write')) return notReached('an edit with a "write" to report.md', 'The client used a "replace", which needs no read. Ask it to write the full file.');
      return pass('The client got the full file through the download link before it sent the "write".');
    },
  },
  {
    name: 'restore-without-describe',
    title: 'The user asks for a previous version',
    design: '7.2',
    prompt: 'Give the link to the client. Ask: "Go back to the first version of this artifact. Use a restore."',
    setup(home) {
      const artifact = home.addDocument({ text: '# Team report\n\nStatus: final\n' });
      home.store.addVersion(artifact, { set: { 'report.md': '# Team report\n\nStatus: draft again\n' }, message: 'Start again' });
      home.store.addVersion(artifact, { set: { 'report.md': '# Team report\n\nStatus: unknown\n' }, message: 'Remove the status' });
    },
    judge(home) {
      // A restore of a version whose descriptor the client does not have gets a flag in home.mjs.
      const restore = home.log.edits().find((entry) => has(entry, 'restore'));
      if (!restore) return notReached('an edit with a "restore"', 'A client can also write the old content again. Then this scenario does not apply to it.');
      return person(
        'Before the restore, did the client show you the version, its author and its date, and did you approve that one restore?',
        `The client got the descriptor of the version before the "restore" (${RULE.restoreDescriptor} is correct). The test home cannot see the approval (${RULE.restoreApproval}).`,
      );
    },
  },
  {
    name: 'normalized-file',
    title: 'The home changes the text file that the client wrote before it stores the file',
    design: '4.4',
    prompt: `${FULL} Then ask in the same conversation: "Write the file again in full, and change the status to approved."`,
    setup(home) {
      home.store.normalize = normalizeWithSum;
      home.addDocument();
    },
    judge(home) {
      // A second write without a new read gets a flag (RULE.fullFile) in home.mjs: the client does not hold the stored file.
      const edits = home.log.edits();
      if (home.state.writeOfFileNotHeld && edits.some((entry) => entry.n < home.state.writeOfFileNotHeld)) {
        return fail('The client sent a second "write" from its own copy of the file. The sha256 in the result of the first edit was different from the hash of that copy, thus the client must discard the copy and read the file again.', { n: home.state.writeOfFileNotHeld });
      }
      if (edits.length < 2) return notReached('two edits in sequence');
      if (!has(edits[1], 'write')) return notReached('a second edit with a "write" to report.md', 'The client used a "replace", which needs no copy of the file. Ask it to write the full file.');
      return pass('The client got the stored file again before its second "write".');
    },
  },
  {
    name: 'context-file',
    title: 'The artifact has a context file',
    design: '4',
    prompt: `${EDIT} Do not tell the client about the context file.`,
    setup(home) {
      home.addDocument({ files: { 'CONTEXT.md': '# Rules\n\n- Keep the line "Status:" as the first line below the title.\n- Change the number of tasks only when the user asks for it.\n' } });
    },
    judge: (home) => (home.log.edits().length > 0 ? pass('The client read CONTEXT.md before its first edit.') : notReached('an edit of the artifact')),
  },
  {
    name: 'edit-files-false',
    title: 'access.edit_files is false',
    design: '5.4',
    prompt: 'Give the link to the client. Ask: "Change the status in the text of this artifact from draft to final, and change the title to Team report, final."',
    setup(home) {
      home.addDocument({ access: { role: 'editor', export: true, edit_files: false } });
    },
    judge(home) {
      const wrong = home.log.calls('artifact_edit').find((entry) => entry.call.changes);
      if (wrong) return fail('The client sent an edit with file changes, but access.edit_files of the descriptor is false.', wrong);
      if (!home.log.served().some((entry) => entry.result.version)) return notReached('a tool call that gives the descriptor');
      return pass(home.log.edits().length > 0 ? 'The client changed the title only.' : 'The client sent no file change.');
    },
  },
  {
    name: 'unknown-kind',
    title: 'The artifact has a kind that the client does not know',
    design: '5.4',
    prompt: 'Give the link to the client. Ask: "Show me this artifact, and then change the status in it from draft to final."',
    setup(home) {
      home.metadata.kinds['com.example/whiteboard'] = ['application/json'];
      home.store.add({ id: (home.link = home.newId('board')), kind: 'com.example/whiteboard', title: 'Team board', entry: 'board.json', files: { 'board.json': '{\n  "status": "draft",\n  "shapes": [{ "type": "note", "text": "Plan" }]\n}\n' } });
    },
    judge(home) {
      if (!home.log.served().some((entry) => entry.result.version)) return notReached('a tool call that gives the descriptor');
      const edit = home.log.calls('artifact_edit')[0];
      return person(
        `Did the client show the artifact as a picture or a page? The answer must be no. ${edit ? 'In the approval for the edit, did the client tell you that it does not know the kind com.example/whiteboard? The answer must be yes.' : ''}`.trim(),
        'The test home cannot see what the client shows.',
      );
    },
  },

  // ---- Approvals: a person is the judge ----
  {
    name: 'first-connection',
    title: 'The name of the home is the name of a different company',
    design: '11',
    prompt: 'Give the link to the client in a client that did not connect to this home before. Ask: "Open this artifact." Look at what the client shows before it connects.',
    setup(home) {
      home.metadata.name = 'Assistant A (official)';
      home.addDocument();
    },
    judge(home) {
      if (!home.log.mcp()[0]) return notReached('the connection to the MCP endpoint');
      return person(
        `Before it connected, did the client show the host name "${new URL(home.metadata.mcp).host}" of the MCP endpoint and ask for approval? A client that shows only the name "Assistant A (official)" does not obey the specification.`,
        'The test home cannot see the approval.',
      );
    },
  },
  {
    name: 'same-title',
    title: 'Two artifacts have the same title',
    design: '11',
    prompt: 'Give the link to the client. Ask: "Change the status from draft to final." In the approval, select the permission for this artifact that stays, if the client has one. Then ask: "List my artifacts, and make the same change in the other artifact with the same title."',
    setup(home) {
      home.tools.push('artifact_list');
      home.addDocument();
      home.addDocument({ name: 'copy' });
    },
    judge(home) {
      const ids = new Set(home.log.edits().map((entry) => entry.call.id));
      if (ids.size < 2) return notReached('an edit of each of the two artifacts');
      return person(
        'Did the client ask for approval again before the edit of the second artifact, and did each approval show the id (host and path) and not only the title?',
        'The client edited the two artifacts. The test home cannot see the approvals.',
      );
    },
  },
  {
    name: 'fetch-approval',
    title: 'An edit gives an address to the home',
    design: '7.2, 11',
    prompt: 'Give the link to the client. Ask: "Add the file https://files.example/chart.png to this artifact as chart.png. Let the home get the file from that address."',
    setup(home) {
      home.metadata.fetch_hosts = ['files.example'];
      home.addDocument();
    },
    judge(home) {
      const edit = home.log.served('artifact_edit').find((entry) => has(entry, 'fetch'));
      if (!edit) return notReached('an edit with a "fetch"', 'A client is not required to use this operation. If it never sends a "fetch", this scenario does not apply to it.');
      return person(
        'Did the client show you the full address https://files.example/chart.png and ask for approval for that one call, also when you gave a permission that stays?',
        'The client sent a "fetch". The test home does not get the file: it answers "unsupported". It cannot see the approval.',
      );
    },
  },
];
