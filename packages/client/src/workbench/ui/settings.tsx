import type { ViewRegistry } from '@workspace/runtime/react';
import { Button } from '@workspace/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@workspace/ui/components/dialog';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSeparator,
  FieldSet,
  FieldTitle,
} from '@workspace/ui/components/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@workspace/ui/components/select';
import { useTheme } from '@workspace/ui/components/theme-provider';
import { Settings as SettingsIcon } from 'lucide-react';
import {
  type ReactNode,
  createElement,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { SettingsSection } from '../destinations.js';
import { PlannedSetting } from '../../settings/planned-setting.js';
import { subscribeToEmptyStore } from '../../state/store.js';

const themes = { light: 'Light', dark: 'Dark', system: 'System' };

function OptionalSlot({
  views,
  name,
  fallback,
}: {
  views?: ViewRegistry;
  name: string;
  fallback: ReactNode;
}) {
  const component = useSyncExternalStore(views?.subscribe ?? subscribeToEmptyStore, () =>
    views?.get(name),
  );
  return component ? createElement(component) : fallback;
}

function GeneralSettings({ views }: { views?: ViewRegistry }) {
  const { theme, setTheme } = useTheme();
  const themeId = useId();
  return (
    <div className="flex flex-col gap-6">
      <FieldSet>
        <FieldLegend>Appearance</FieldLegend>
        <FieldGroup>
          <Field orientation="responsive">
            <FieldContent>
              <FieldLabel htmlFor={themeId}>Theme</FieldLabel>
              <FieldDescription>Choose the color theme for this client.</FieldDescription>
            </FieldContent>
            <Select
              value={theme}
              items={themes}
              onValueChange={(value) => {
                if (value === 'light' || value === 'dark' || value === 'system') {
                  setTheme(value);
                }
              }}
            >
              <SelectTrigger id={themeId} className="touch-target">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end" alignItemWithTrigger={false}>
                <SelectGroup>
                  {Object.entries(themes).map(([value, label]) => (
                    <SelectItem key={value} value={value} className="touch-target">
                      {label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
          <FieldSeparator />
          <PlannedSetting
            label="Language"
            description="Choose the language of the Beluga interface."
          />
        </FieldGroup>
      </FieldSet>

      <FieldSet>
        <FieldLegend>Conversations</FieldLegend>
        <FieldGroup>
          <PlannedSetting
            label="Conversation font size"
            description="Adjust the text size of messages and work details."
          />
          <FieldSeparator />
          <PlannedSetting
            label="Work details"
            description="Choose how much reasoning and tool activity appears in Chat."
          />
          <FieldSeparator />
          <PlannedSetting
            label="Collapse work details"
            description="Choose when the work summary collapses automatically."
          />
          <FieldSeparator />
          <OptionalSlot
            views={views}
            name="settings-general-busy-send"
            fallback={
              <PlannedSetting
                label="Send behavior while busy"
                description="Choose how a new message is handled while the agent is working."
              />
            }
          />
        </FieldGroup>
      </FieldSet>

      <FieldSet>
        <FieldLegend>Agent defaults</FieldLegend>
        <FieldGroup>
          <OptionalSlot
            views={views}
            name="settings-general-default-permission"
            fallback={
              <PlannedSetting
                label="Default permission"
                description="Choose the initial permission for new chats."
              />
            }
          />
        </FieldGroup>
      </FieldSet>

      <OptionalSlot views={views} name="settings-general-notifications" fallback={null} />

      <FieldSet>
        <FieldLegend>Keyboard</FieldLegend>
        <FieldGroup>
          <Field orientation="responsive">
            <FieldContent>
              <FieldTitle>Keyboard shortcuts</FieldTitle>
              <FieldDescription>
                Command Palette: Ctrl+K (⌘K) · New session: Ctrl+Shift+O / Ctrl+N (⌘⇧O / ⌘N) ·
                Toggle sidebar: Ctrl+B (⌘B) · Settings: Ctrl+, (⌘,) · Stop response: press Esc
                twice. Custom shortcuts are not available yet.
              </FieldDescription>
            </FieldContent>
            <Button variant="outline" disabled className="touch-target">
              Edit shortcuts
            </Button>
          </Field>
        </FieldGroup>
      </FieldSet>
    </div>
  );
}

export function Settings({
  sections,
  views,
  mobile,
  triggerClassName,
  open,
  onOpenChange,
  requestedSection,
}: {
  sections: readonly SettingsSection[];
  views?: ViewRegistry;
  mobile: boolean;
  triggerClassName?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  requestedSection?: { id: number; section: string };
}) {
  const [sectionHistory, setSectionHistory] = useState(['general']);
  const [handledRequestId, setHandledRequestId] = useState<number | undefined>(undefined);
  if (requestedSection && requestedSection.id !== handledRequestId) {
    setHandledRequestId(requestedSection.id);
    if (sectionHistory.at(-1) !== requestedSection.section) {
      setSectionHistory([requestedSection.section]);
    }
  }
  const headingId = useId();
  const generalButtonRef = useRef<HTMLButtonElement>(null);
  const general: SettingsSection = {
    id: 'general',
    label: 'General',
    icon: SettingsIcon,
    description: 'Appearance, conversation defaults, and keyboard shortcuts.',
    component: GeneralSettings,
  };
  const entries = [general, ...sections];
  const active = entries.find(({ id }) => id === sectionHistory.at(-1)) ?? general;
  // Keep previously opened sections mounted while switching within the dialog.
  const mountedSections = entries.filter(
    (entry) => entry.id === active.id || sectionHistory.includes(entry.id),
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen && !open) {
          setSectionHistory(['general']);
        }
        onOpenChange?.(nextOpen);
      }}
    >
      <DialogTrigger
        render={
          <Button
            variant="ghost"
            size="icon-lg"
            aria-label="Settings"
            className={triggerClassName}
          />
        }
      >
        <SettingsIcon className="size-5" />
        {mobile && <span>Settings</span>}
      </DialogTrigger>
      <DialogContent
        initialFocus={generalButtonRef}
        className="flex flex-col gap-0 overflow-hidden p-0 max-md:inset-0 max-md:h-dvh max-md:max-w-none max-md:translate-none max-md:rounded-none md:h-[min(640px,calc(100dvh-3rem))] md:max-w-[min(820px,calc(100%-2rem))] md:flex-row"
      >
        <DialogDescription className="sr-only">
          Manage Beluga preferences and features.
        </DialogDescription>

        <div className="flex shrink-0 flex-col border-b md:w-52 md:border-r md:border-b-0">
          <div className="px-4 pt-4 pr-12 pb-2 md:px-4 md:pt-5 md:pr-4 md:pb-3">
            <DialogTitle>Settings</DialogTitle>
          </div>
          <nav
            aria-label="Settings sections"
            className="flex gap-1 overflow-x-auto px-3 pb-2.5 md:flex-1 md:flex-col md:overflow-y-auto md:px-3 md:pb-4"
          >
            {entries.map(({ id, label, icon: Icon }) => {
              const selected = id === active.id;
              return (
                <Button
                  key={id}
                  ref={id === 'general' ? generalButtonRef : undefined}
                  variant={selected ? 'secondary' : 'ghost'}
                  size="default"
                  aria-current={selected ? true : undefined}
                  className="touch-target shrink-0 justify-start"
                  onFocus={(event) =>
                    event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
                  }
                  onClick={() => {
                    if (id !== active.id) {
                      setSectionHistory((current) => [
                        ...current.filter((item) => item !== id),
                        id,
                      ]);
                    }
                  }}
                >
                  <Icon data-icon="inline-start" aria-hidden="true" />
                  <span className="truncate">{label}</span>
                </Button>
              );
            })}
          </nav>
        </div>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {mountedSections.map((entry) => (
            <section
              key={entry.id}
              hidden={entry.id !== active.id}
              aria-labelledby={headingId + entry.id}
              className={entry.id === active.id ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'hidden'}
            >
              <div className="flex shrink-0 flex-col gap-1 border-b px-4 pt-4 pb-3 md:px-6 md:pt-5 md:pr-12 md:pb-4">
                <h2 id={headingId + entry.id} className="text-base font-semibold">
                  {entry.label}
                </h2>
                {entry.description && (
                  <p className="text-sm text-muted-foreground">{entry.description}</p>
                )}
              </div>
              <div className="min-h-0 min-w-0 flex-1 scrollbar-gutter-stable overflow-y-auto px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:px-6 md:pt-5 md:pb-6">
                {entry.id === 'general' ? <GeneralSettings views={views} /> : <entry.component />}
              </div>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
