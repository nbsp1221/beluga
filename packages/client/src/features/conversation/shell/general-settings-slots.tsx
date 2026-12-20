import { type AccessMode, accessModeSchema } from '@workspace/protocol/host';
import { Button } from '@workspace/ui/components/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@workspace/ui/components/dialog';
import { Field, FieldContent, FieldDescription, FieldLabel } from '@workspace/ui/components/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@workspace/ui/components/select';
import { toast } from '@workspace/ui/components/toast';
import { useId, useRef, useState, useSyncExternalStore } from 'react';
import type { ConversationClient } from '../contract.js';
import {
  type BusySendBehavior,
  setBusySendBehavior,
  useBusySendBehavior,
} from '../data/busy-send-preference.js';

const busySendLabels: Record<BusySendBehavior, string> = {
  'queue': 'Queue',
  'stop-and-send': 'Stop and send',
};

const accessModeLabels: Record<AccessMode, string> = {
  'read-only': 'Read only',
  'workspace-write': 'Workspace write',
  'full-access': 'Full access',
};

export function BusySendSettingField() {
  const id = useId();
  const behavior = useBusySendBehavior();

  return (
    <Field orientation="responsive">
      <FieldContent>
        <FieldLabel htmlFor={id}>Send behavior while busy</FieldLabel>
        <FieldDescription>
          Choose how a new message is handled while the agent is working.
        </FieldDescription>
      </FieldContent>
      <Select
        value={behavior}
        items={busySendLabels}
        onValueChange={(value) => {
          if (value === 'queue' || value === 'stop-and-send') {
            setBusySendBehavior(value);
          }
        }}
      >
        <SelectTrigger id={id} className="touch-target">
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end" alignItemWithTrigger={false}>
          <SelectGroup>
            {Object.entries(busySendLabels).map(([value, label]) => (
              <SelectItem key={value} value={value} className="touch-target">
                {label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </Field>
  );
}

export function DefaultPermissionSettingField({
  client,
  hostLabel,
}: {
  client: ConversationClient;
  hostLabel?: string;
}) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const currentMode: AccessMode = snapshot.defaultAccessMode ?? 'read-only';
  const [saving, setSaving] = useState(false);
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false);

  const save = async (mode: AccessMode) => {
    if (!client.setDefaultAccessMode || saving || mode === currentMode) {
      return;
    }
    setSaving(true);
    try {
      await client.setDefaultAccessMode(mode);
    } catch (error) {
      toast.add({
        type: 'error',
        title:
          error instanceof Error && error.message
            ? error.message
            : 'Could not update default permission.',
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Field orientation="responsive">
        <FieldContent>
          <FieldLabel htmlFor={id}>Default permission</FieldLabel>
          <FieldDescription>
            Choose the initial permission for new chats. Presets that do not support the selected
            mode fall back to Read only.
          </FieldDescription>
        </FieldContent>
        <Select
          value={currentMode}
          items={accessModeLabels}
          disabled={saving || !client.setDefaultAccessMode}
          onValueChange={(value) => {
            const parsed = accessModeSchema.safeParse(value);
            if (!parsed.success || parsed.data === currentMode) {
              return;
            }
            if (parsed.data === 'full-access') {
              setConfirmingFullAccess(true);
            } else {
              void save(parsed.data);
            }
          }}
        >
          <SelectTrigger ref={triggerRef} id={id} className="touch-target">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false}>
            <SelectGroup>
              {Object.entries(accessModeLabels).map(([value, label]) => (
                <SelectItem key={value} value={value} className="touch-target">
                  {label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </Field>

      <Dialog open={confirmingFullAccess} onOpenChange={setConfirmingFullAccess}>
        <DialogContent showCloseButton={false} initialFocus={cancelRef} finalFocus={triggerRef}>
          <DialogHeader>
            <DialogTitle>
              {hostLabel
                ? `Default to Full access on ${hostLabel}?`
                : 'Default to Full access for new chats?'}
            </DialogTitle>
            <DialogDescription>
              New conversations using compatible presets will start with Full access, allowing the
              agent to run shell commands and modify files outside the workspace with the Host
              account’s permissions.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose
              render={
                <Button type="button" ref={cancelRef} variant="outline" className="touch-target" />
              }
            >
              Cancel
            </DialogClose>
            <DialogClose
              render={
                <Button
                  type="button"
                  className="touch-target"
                  onClick={() => void save('full-access')}
                />
              }
            >
              Set Full access as default
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
