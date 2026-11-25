import { existsSync } from 'node:fs';
import { grantFile, listSites, removeSite, siteKey, tokenAccount } from '@uncage/agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureIo, cliWorld, fakeTerminal } from '../test-site.js';
import { connectCommand } from './connect.js';

let w: Awaited<ReturnType<typeof cliWorld>>;
let key: string;

beforeEach(async () => {
  w = await cliWorld();
  key = siteKey(w.site.origin);
});
afterEach(async () => {
  await w.close();
});


describe('uncage connect', () => {
  it('connect via loopback pairs and asks on the TTY', async () => {
    const term = fakeTerminal({ tty: true, answers: ['127.0.0.1'] });
    const io = captureIo();
    expect(await connectCommand(w.deps({ terminal: term })).run([w.site.origin], io)).toBe(0);
    // The pair page was approved in the (fake) browser and the callback answered it.
    expect(w.pages).toEqual(['You can close this tab and return to the terminal.\n']);
    // Identity warnings come before the browser opens.
    const out = io.stdout.join('\n');
    expect(out.indexOf('bare IP address')).toBeGreaterThanOrEqual(0);
    expect(out.indexOf('bare IP address')).toBeLessThan(out.indexOf('Opening'));
    // The capabilities were listed in the terminal, and the user typed the domain.
    expect(out).toContain('Allow 127.0.0.1 to use this computer?');
    expect(term.questions).toEqual([{ question: 'Type 127.0.0.1 to allow, anything else cancels: ', hidden: false }]);
    expect(existsSync(grantFile(w.home, key))).toBe(true);
    const ctx = await w.context();
    expect((await ctx.grants.get(key))?.manifestHash).toBe(await w.hash());
    expect(await ctx.secrets.get(tokenAccount(key))).not.toBeNull();
    expect(out).toContain(`Connected this computer to ${w.site.origin} as "test-box".`);
    expect(out).toContain('Start the agent so the site can use this computer: uncage agent');
    const [machine] = await w.site.machines();
    expect(machine).toMatchObject({ name: 'test-box', os: 'linux' });
  });

  it('a wrong answer on the TTY declines: exit 1, nothing kept, the machine revoked on the hub', async () => {
    const io = captureIo();
    expect(await connectCommand(w.deps({ terminal: fakeTerminal({ tty: true, answers: ['y'] }) })).run([w.site.origin], io)).toBe(1);
    expect(io.stderr.join('\n')).toContain(`Not allowed: this computer is not connected to ${w.site.origin}.`);
    expect(await listSites(w.home)).toEqual([]);
    expect(existsSync(grantFile(w.home, key))).toBe(false);
    expect(await w.site.machines()).toEqual([]);
  });

  it('connect without a TTY and without --accept-grant is pending with exit 3 and prints both follow-ups', async () => {
    const io = captureIo();
    // --no-browser prints the address; the person opens it in a signed-in browser.
    const printed = io.out;
    io.out = (t: string) => {
      printed(t);
      const url = /http:\/\/\S+\/uncage\/pair\?\S+/.exec(t)?.[0];
      if (url) void w.site.approve(url);
    };
    const term = fakeTerminal({ tty: false });
    expect(await connectCommand(w.deps({ terminal: term, openBrowser: async () => expect.fail('--no-browser opened a browser') })).run([w.site.origin, '--no-browser'], io)).toBe(3);
    const hash = await w.hash();
    const out = io.stdout.join('\n');
    expect(out).toContain('Open this address in a browser where you are signed in to');
    expect(out).toContain(`uncage sites accept ${w.site.origin}\n`);
    expect(out).toContain(`uncage sites accept ${w.site.origin} --accept-grant ${hash}`);
    expect(term.questions).toEqual([]);
    const ctx = await w.context();
    expect(await ctx.grants.get(key)).toBeNull();
    expect((await ctx.grants.getPending(key))?.manifestHash).toBe(hash);
    expect((await listSites(w.home)).map((s) => s.siteKey)).toEqual([key]);
  });

  it('connect --accept-grant <hash> accepts without asking', async () => {
    const term = fakeTerminal({ tty: true });
    const io = captureIo();
    expect(await connectCommand(w.deps({ terminal: term })).run([w.site.origin, '--accept-grant', await w.hash()], io)).toBe(0);
    expect(term.questions).toEqual([]);
    expect((await (await w.context()).grants.get(key))?.manifestHash).toBe(await w.hash());
  });

  it('--accept-grant with another hash leaves it pending (exit 3); a malformed one is a usage error', async () => {
    const io = captureIo();
    expect(await connectCommand(w.deps()).run([w.site.origin, '--accept-grant', `sha256:${'0'.repeat(64)}`], io)).toBe(3);
    expect(await (await w.context()).grants.get(key)).toBeNull();
    await expect(connectCommand(w.deps()).run(['https://x.test', '--accept-grant', 'nope'], captureIo())).rejects.toMatchObject({ exitCode: 2 });
  });

  it('connect --ticket - reads stdin, strips CRLF, refuses empty', async () => {
    const { ticket } = await w.site.issueTicket();
    const io = captureIo();
    const piped = fakeTerminal({ stdin: `${ticket}\r\n` });
    expect(await connectCommand(w.deps({ terminal: piped })).run([w.site.origin, '--ticket', '-', '--accept-grant', await w.hash()], io)).toBe(0);
    expect(piped.questions).toEqual([]);
    expect(w.pages).toEqual([]); // no browser
    expect((await (await w.context()).grants.get(key))?.manifestHash).toBe(await w.hash());

    for (const stdin of ['', '\r\n', '  \n']) {
      await expect(connectCommand(w.deps({ terminal: fakeTerminal({ stdin }) })).run([w.site.origin, '--ticket', '-'], captureIo())).rejects.toMatchObject({
        code: 'usage',
        exitCode: 2,
        message: expect.stringContaining('No ticket on stdin'),
      });
    }
  });

  it('--ticket - on a terminal asks with hidden echo', async () => {
    const { ticket } = await w.site.issueTicket();
    const term = fakeTerminal({ tty: true, answers: [ticket, '127.0.0.1'] });
    expect(await connectCommand(w.deps({ terminal: term })).run([w.site.origin, '--ticket', '-'], captureIo())).toBe(0);
    expect(term.questions[0]).toEqual({ question: 'Paste the connection ticket (it is not shown): ', hidden: true });
  });

  it('an expired ticket fails with the hub message and exit 1; so does a used one', async () => {
    const { ticket } = await w.site.issueTicket();
    w.site.advance(11 * 60_000);
    await expect(connectCommand(w.deps({ terminal: fakeTerminal({ stdin: ticket }) })).run([w.site.origin, '--ticket', '-'], captureIo())).rejects.toMatchObject({
      code: 'ticket_expired',
      exitCode: 1,
      message: `Could not connect to ${w.site.origin}: This connection ticket has expired`,
    });
    expect(await listSites(w.home)).toEqual([]);

    const fresh = await w.site.issueTicket();
    const run = () => connectCommand(w.deps({ terminal: fakeTerminal({ stdin: fresh.ticket }) })).run([w.site.origin, '--ticket', '-', '--accept-grant', `sha256:${'1'.repeat(64)}`], captureIo());
    expect(await run()).toBe(3);
    const ctx = await w.context();
    // Forget it here so the second use reaches the hub.
    await ctx.secrets.delete(tokenAccount(key));
    await removeSite({ home: w.home, siteKey: key, secrets: ctx.secrets, grants: ctx.grants });
    await expect(run()).rejects.toMatchObject({ code: 'ticket_used', exitCode: 1, message: expect.stringContaining('This connection ticket was already used') });
  });

  it('ticket never appears in log output', async () => {
    const { ticket } = await w.site.issueTicket();
    const io = captureIo();
    expect(await connectCommand(w.deps({ terminal: fakeTerminal({ stdin: `${ticket}\n` }) })).run([w.site.origin, '--ticket', '-'], io)).toBe(3);
    // On the command line (allowed, with a tip): still never printed or logged.
    const second = await w.site.issueTicket();
    const ctx = await w.context();
    await removeSite({ home: w.home, siteKey: key, secrets: ctx.secrets, grants: ctx.grants });
    const io2 = captureIo();
    expect(await connectCommand(w.deps()).run([w.site.origin, '--ticket', second.ticket], io2)).toBe(3);
    expect(io2.stderr.join('\n')).toContain('"--ticket -" reads the ticket from stdin');
    // A failing one too.
    const io3 = captureIo();
    await expect(connectCommand(w.deps()).run(['http://127.0.0.1:9', '--ticket', 'tkt-secret-value'], io3)).rejects.toThrow();
    const everything = [io.text(), io2.text(), io3.text(), JSON.stringify(w.logs)].join('\n');
    expect(w.logs.length).toBeGreaterThan(0);
    for (const t of [ticket, second.ticket, 'tkt-secret-value']) expect(everything).not.toContain(t);
  });

  it('connect refuses a second account with exit 4', async () => {
    expect(await connectCommand(w.deps()).run([w.site.origin, '--accept-grant', await w.hash()], captureIo())).toBe(0);
    const { ticket } = await w.site.issueTicket('u2');
    for (const args of [[w.site.origin], [w.site.origin, '--ticket', '-']]) {
      w.pages.length = 0;
      await expect(connectCommand(w.deps({ terminal: fakeTerminal({ stdin: ticket }) })).run(args, captureIo())).rejects.toMatchObject({
        code: 'already_bound',
        exitCode: 4,
        message: `This computer is already connected to ${w.site.origin} as another account. Run: uncage sites revoke ${w.site.origin}`,
      });
      expect(w.pages).toEqual([]);
    }
    // The first pairing is untouched.
    expect((await w.site.machines('u1')).length).toBe(1);
    expect(await w.site.machines('u2')).toEqual([]);
  });

  it('usage errors exit 2', async () => {
    for (const args of [[], ['a', 'b'], ['x', '--bogus'], ['x', '--ticket']]) {
      await expect(connectCommand(w.deps()).run(args, captureIo())).rejects.toMatchObject({ exitCode: 2 });
    }
  });
});
