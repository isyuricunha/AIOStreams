import { t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import React from 'react';
import { toast } from 'sonner';
import { useQuery } from '@tanstack/react-query';
import { Switch } from '@aiostreams/ui/switch';
import { Button } from '@aiostreams/ui/button';
import { Modal } from '@aiostreams/ui/modal';
import { TextInput } from '@aiostreams/ui/text-input';
import {
  ConfirmationDialog,
  useConfirmationDialog,
} from '@aiostreams/ui/shared/confirmation-dialog';
import { JellyfinError } from '@/lib/jellyfin/client';
import { useSession } from '@/lib/jellyfin/session';
import type { AiostreamsUser } from '@/lib/jellyfin/types';
import { useOwnAvatar } from '@/lib/jellyfin/history';
import { useCanSwitch } from '@/lib/profiles';
import { configureUrl } from '@/lib/paths';
import { serverAddress } from '@/lib/jellyfin/servers';
import { settings, useSetting } from '@/lib/settings';
import { useServerInfo } from '@/lib/jellyfin/server-info';
import { UserAvatar } from '@/components/user-avatar';
import { SettingsCard, SettingsRow } from './_components/settings-card';

export function AccountSection() {
  const { client, user, switchUser, signOut, changeServer } = useSession();
  const info = useServerInfo();
  const avatar = useOwnAvatar();
  const several = useCanSwitch();
  const [askWho, setAskWho] = useSetting(settings.account.askWho);
  const configure = configureUrl(client.base, info);
  const confirmSignOut = useConfirmationDialog({
    title: t`Sign out`,
    description: __STANDALONE__
      ? t`Sign out of this server?`
      : t`Sign out of this browser?`,
    actionText: t`Sign out`,
    onConfirm: signOut,
  });
  const button = 'w-full rounded-full sm:w-auto';
  const quickConnect = useQuery({
    queryKey: ['jf-quick-connect-enabled', client.base],
    queryFn: () =>
      client.get<boolean>('/QuickConnect/Enabled').catch(() => false),
    staleTime: 5 * 60_000,
  });
  const [approving, setApproving] = React.useState(false);
  const [changingPin, setChangingPin] = React.useState(false);
  const minimum = (user as AiostreamsUser).aiostreams?.selfPinMinimum;

  return (
    <>
      <SettingsCard>
        <SettingsRow
          label={
            <span className="flex items-center gap-3">
              <UserAvatar name={user.Name} src={avatar} className="size-10" />
              <span>
                <span className="block text-base">{user.Name}</span>
                <span className="block font-normal text-[--muted]">
                  {info.name ?? serverAddress(client.base)}
                </span>
              </span>
            </span>
          }
        >
          <Button
            intent="gray-outline"
            className={button}
            onClick={() => confirmSignOut.open()}
          >
            <Trans>Sign out</Trans>
          </Button>
        </SettingsRow>
        {minimum && (
          <SettingsRow
            label={t`Profile PIN`}
            help={t`Change the PIN for the profile you're using.`}
          >
            <Button
              intent="gray-outline"
              className={button}
              onClick={() => setChangingPin(true)}
            >
              <Trans>Change PIN</Trans>
            </Button>
          </SettingsRow>
        )}
        {several && (
          <SettingsRow
            label={t`Switch profile`}
            help={t`Watch as someone else on this configuration. A profile with a PIN needs it again after switching away.`}
          >
            <Button
              intent="gray-outline"
              className={button}
              onClick={switchUser}
            >
              <Trans>Switch</Trans>
            </Button>
          </SettingsRow>
        )}
        {changeServer && (
          <SettingsRow label={t`Server`} help={serverAddress(client.base)}>
            <Button
              intent="gray-outline"
              className={button}
              onClick={changeServer}
            >
              <Trans>Change server</Trans>
            </Button>
          </SettingsRow>
        )}
        {quickConnect.data && (
          <SettingsRow
            label={t`Quick Connect`}
            help={t`Sign another device in as you, with the code it shows.`}
          >
            <Button
              intent="gray-outline"
              className={button}
              onClick={() => setApproving(true)}
            >
              <Trans>Enter a code</Trans>
            </Button>
          </SettingsRow>
        )}
        {configure && (
          <SettingsRow
            label={t`Configuration`}
            help={t`Addons, catalogs and profiles are set up on the configuration page.`}
          >
            <Button
              intent="gray-outline"
              className={button}
              onClick={() => window.open(configure, '_blank')}
            >
              <Trans>Open</Trans>
            </Button>
          </SettingsRow>
        )}
      </SettingsCard>
      {several && (
        <SettingsCard
          name="who-s-watching"
          title={t`Who's watching`}
          holds="device"
        >
          <Switch
            side="right"
            label={t`Ask when the app opens`}
            help={t`Also when you come back to it after half an hour. Whoever was watching carries on without their PIN.`}
            value={askWho}
            onValueChange={setAskWho}
          />
        </SettingsCard>
      )}
      <ConfirmationDialog {...confirmSignOut} />
      {changingPin && minimum && (
        <ChangePinDialog
          minimum={minimum}
          onClose={() => setChangingPin(false)}
        />
      )}
      <QuickConnectDialog
        open={approving}
        onClose={() => setApproving(false)}
      />
    </>
  );
}

const cleanPin = (value: string) => value.replace(/\D/g, '').slice(0, 12);

function ChangePinDialog({
  minimum,
  onClose,
}: {
  minimum: 4 | 6;
  onClose(): void;
}) {
  const { client, signOut } = useSession();
  const [current, setCurrent] = React.useState('');
  const [next, setNext] = React.useState('');
  const [confirmation, setConfirmation] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const canSave =
    current.length >= 4 &&
    next.length >= minimum &&
    next === confirmation &&
    current !== next;
  const input = {
    type: 'password',
    inputMode: 'numeric' as const,
    autoComplete: 'off',
    maxLength: 12,
    disabled: busy,
  };
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSave || busy) return;
    setError(null);
    setBusy(true);
    try {
      await client.post('/Users/Me/Pin', {
        currentPin: current,
        newPin: next,
        confirmPin: confirmation,
      });
    } catch (failure) {
      const status =
        failure instanceof JellyfinError ? failure.status : undefined;
      if (status === 401) {
        onClose();
        toast.error(t`This session ended. Sign in again to change your PIN.`);
        signOut();
        return;
      }
      setError(
        status === 403 || status === 429
          ? t`Check your current PIN. If you tried several times, wait a bit and try again.`
          : status === 409
            ? t`Your profile changed. Sign in again and retry.`
            : t`Could not change your PIN. Try again.`
      );
      setBusy(false);
      return;
    }
    onClose();
    toast.success(t`PIN changed. Sign in with your new PIN.`);
    signOut();
  };
  return (
    <Modal
      data-ui="dialog"
      data-name="change-pin"
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={t`Change PIN`}
      description={t`After saving, sign in again with your new PIN.`}
    >
      <form className="space-y-4" onSubmit={save}>
        <TextInput
          {...input}
          label={t`Current PIN`}
          value={current}
          onValueChange={(value) => setCurrent(cleanPin(value))}
          autoFocus
        />
        <TextInput
          {...input}
          label={t`New PIN`}
          value={next}
          onValueChange={(value) => setNext(cleanPin(value))}
        />
        <p className="text-sm text-[--muted]">
          {minimum === 6 ? t`Use 6 to 12 digits.` : t`Use 4 to 12 digits.`}
        </p>
        <TextInput
          {...input}
          label={t`Confirm new PIN`}
          value={confirmation}
          onValueChange={(value) => setConfirmation(cleanPin(value))}
        />
        {error && (
          <p role="alert" className="text-sm text-[--red]">
            {error}
          </p>
        )}
        <Button
          type="submit"
          intent="white"
          className="w-full rounded-full"
          disabled={!canSave || busy}
          loading={busy}
        >
          <Trans>Save PIN</Trans>
        </Button>
      </form>
    </Modal>
  );
}

function QuickConnectDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose(): void;
}) {
  const { client } = useSession();
  const [code, setCode] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!open) return;
    setCode('');
    setError(null);
  }, [open]);
  const approve = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    // A code no device is waiting with is false, or not found.
    const approved = await client
      .post<boolean>('/QuickConnect/Authorize', undefined, { code })
      .catch(() => false);
    setBusy(false);
    if (!approved) return setError(t`No device is waiting with that code.`);
    toast.success(t`The device is signed in`);
    onClose();
  };
  return (
    <Modal
      data-ui="dialog"
      data-name="quick-connect"
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={t`Quick Connect`}
      description={t`Enter the code the other device shows.`}
    >
      <form onSubmit={approve} className="space-y-4">
        <TextInput
          label={t`Code`}
          inputMode="numeric"
          autoComplete="off"
          autoFocus
          value={code}
          onValueChange={(v) => setCode(v.replace(/\D/g, '').slice(0, 6))}
          error={error ?? undefined}
        />
        <Button
          type="submit"
          intent="white"
          className="w-full rounded-full"
          loading={busy}
          disabled={code.length < 6}
        >
          <Trans>Approve</Trans>
        </Button>
      </form>
    </Modal>
  );
}
