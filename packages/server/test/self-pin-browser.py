"""Verify the built Venaryo Settings → Account UI with a disposable app server."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess

from playwright.sync_api import sync_playwright


BRIDGE = """
const { fork } = require('node:child_process');
const child = fork('test/fixtures/self-pin.mjs', [], {
  execArgv: ['--import', 'tsx'], silent: true,
});
child.stdout.resume();
child.stderr.resume();
child.once('message', value => console.log(JSON.stringify(value)));
process.stdin.once('data', () => child.send('stop'));
child.on('exit', code => process.exit(code || 0));
"""


def authenticate(context, fixture, pin):
    return context.request.post(
        fixture['origin'] + '/jellyfin/Users/AuthenticateByName', data={
            'Username': fixture['uuid'] + '/viewer',
            'Pw': fixture['password'] + '/' + pin,
        }
    )


def open_dialog(context, fixture, pin):
    base = fixture['origin'] + '/jellyfin'
    response = authenticate(context, fixture, pin)
    assert response.status == 200
    session = response.json()
    credentials = {'Servers': [{
        'Id': session['User']['ServerId'],
        'ManualAddress': base,
        'AccessToken': session['AccessToken'],
        'UserId': session['User']['Id'],
        'DateLastAccessed': 0,
        'LastConnectionMode': 2,
    }]}
    page = context.new_page()
    page.add_init_script(
        "if (!sessionStorage.getItem('pin-ready')) {"
        "sessionStorage.setItem('pin-ready', 'yes');"
        "localStorage.setItem('jellyfin_credentials', "
        + json.dumps(json.dumps(credentials)) + "); }"
    )
    page.goto(base + '/web/#/settings?tab=account', wait_until='domcontentloaded')
    page.get_by_role('button', name='Alterar PIN', exact=True).click()
    dialog = page.get_by_role('dialog')
    return page, dialog


def run(context, fixture):
    base = fixture['origin'] + '/jellyfin'
    page, dialog = open_dialog(context, fixture, fixture['current'])
    inputs = dialog.locator('input')
    assert inputs.count() == 3
    assert all(inputs.nth(i).get_attribute('type') == 'password' for i in range(3))

    current = dialog.get_by_label(re.compile(r'^PIN atual\b'))
    current.fill(fixture['wrong'])
    dialog.get_by_label(re.compile(r'^Novo PIN\b')).fill(fixture['next'])
    confirmation = dialog.get_by_label(re.compile(r'^Confirme o novo PIN\b'))
    confirmation.fill(fixture['current'])
    save = dialog.get_by_role('button', name='Salvar PIN')
    assert not save.is_enabled()
    confirmation.fill(fixture['next'])
    is_change = lambda r: r.url == base + '/Users/Me/Pin'
    with page.expect_response(is_change) as denied:
        save.click()
    assert denied.value.status == 403
    assert 'Confira' in dialog.get_by_role('alert').inner_text()
    current.fill(fixture['current'])
    with page.expect_response(is_change) as accepted:
        save.click()
    assert accepted.value.status == 204
    dialog.wait_for(state='hidden')
    page.wait_for_function(
        "!JSON.parse(localStorage.getItem('jellyfin_credentials'))?.Servers?.length"
    )
    assert authenticate(context, fixture, fixture['current']).status == 401
    assert authenticate(context, fixture, fixture['next']).status == 200


def run_revoked_session(context, fixture):
    page, dialog = open_dialog(context, fixture, fixture['next'])
    dialog.get_by_label(re.compile(r'^PIN atual\b')).fill(fixture['next'])
    dialog.get_by_label(re.compile(r'^Novo PIN\b')).fill(fixture['current'])
    dialog.get_by_label(re.compile(r'^Confirme o novo PIN\b')).fill(fixture['current'])
    save = dialog.get_by_role('button', name='Salvar PIN')
    assert save.is_enabled()

    # Another valid session changes the PIN after the first opens the form.
    other = authenticate(context, fixture, fixture['next'])
    assert other.status == 200
    token = other.json()['AccessToken']
    endpoint = fixture['origin'] + '/jellyfin/Users/Me/Pin'
    changed = context.request.post(
        endpoint,
        headers={'Authorization': f'MediaBrowser Client="AIOStreams Web", Token="{token}"'},
        data={'currentPin': fixture['next'], 'newPin': fixture['wrong'], 'confirmPin': fixture['wrong']},
    )
    assert changed.status == 204
    with page.expect_response(lambda response: response.url == endpoint) as refused:
        save.click()
    assert refused.value.status == 401
    page.get_by_text('Sua sessão terminou. Entre de novo para alterar o PIN.', exact=True).wait_for()
    assert page.get_by_text('PIN alterado. Entre com o novo PIN.', exact=True).count() == 0
    dialog.wait_for(state='hidden')
    page.wait_for_function(
        "!JSON.parse(localStorage.getItem('jellyfin_credentials'))?.Servers?.length"
    )
    assert authenticate(context, fixture, fixture['current']).status == 401
    assert authenticate(context, fixture, fixture['wrong']).status == 200


def run_config_bootstrap(context, fixture):
    origin = fixture['origin']
    token_url = origin + '/api/v1/jellyfin/web/token'
    credentials = f"{fixture['uuid']}:{fixture['password']}".encode()
    encoded = base64.b64encode(credentials).decode()
    assert context.request.post(
        origin + '/api/v1/user/session',
        headers={'Authorization': f'Basic {encoded}'},
    ).status == 200

    # The endpoint's real contention is tested across two processes in
    # profile-pin.test.ts. Inject only that response to exercise the built UI.
    attempts = {'startup': 0, 'pin': 0}
    page = context.new_page()

    def temporarily_busy(route):
        key = 'pin' if route.request.post_data else 'startup'
        attempts[key] += 1
        if attempts[key] == 1:
            route.fulfill(
                status=503,
                headers={'Retry-After': '1', 'Cache-Control': 'no-store'},
                json={
                    'success': False,
                    'error': {'code': 'SERVICE_UNAVAILABLE', 'message': 'Try again'},
                },
            )
        else:
            route.continue_()

    page.route(token_url, temporarily_busy)
    page.goto(origin + '/jellyfin/web/', wait_until='domcontentloaded')
    page.get_by_role('heading', name='O servidor está ocupado', exact=True).wait_for()
    assert attempts == {'startup': 1, 'pin': 0}
    assert 'aiostreams.has-config-session=' in page.evaluate('document.cookie')
    page.get_by_role('button', name='Tentar novamente', exact=True).click()

    pin = page.get_by_label('PIN', exact=True)
    pin.fill(fixture['ownerPin'])
    sign_in = page.get_by_role('button', name='Continuar', exact=True)
    with page.expect_response(lambda res: res.url == token_url) as busy:
        sign_in.click()
    assert busy.value.status == 503
    page.get_by_text('O servidor está ocupado. Tente de novo em instantes.').wait_for()
    assert page.get_by_text('That did not match. Try again.', exact=True).count() == 0
    pin.fill(fixture['ownerPin'])
    with page.expect_response(lambda res: res.url == token_url) as accepted:
        sign_in.click()
    assert accepted.value.status == 200
    assert accepted.value.json()['data']['AccessToken']
    assert attempts == {'startup': 2, 'pin': 2}


def main():
    process = subprocess.Popen(
        ['node', '-e', BRIDGE],
        cwd=Path(__file__).resolve().parents[1],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        fixture = json.loads(process.stdout.readline())
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                executable_path=os.environ.get('CHROMIUM_PATH'), headless=True,
                args=['--disable-dev-shm-usage'],
            )
            try:
                run(browser.new_context(locale='pt-BR'), fixture)
                run_revoked_session(browser.new_context(locale='pt-BR'), fixture)
                run_config_bootstrap(browser.new_context(locale='pt-BR'), fixture)
            finally:
                browser.close()
        print('Passed: PT-BR PIN change, safe sign-out, and saved-session retry.')
    finally:
        if process.poll() is None:
            process.stdin.write('stop\n')
            process.stdin.flush()
        process.wait(timeout=15)


if __name__ == '__main__':
    main()
