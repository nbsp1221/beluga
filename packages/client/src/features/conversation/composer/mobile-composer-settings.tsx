import type { ModelOption, RunSettings } from '@workspace/protocol/host';
import { Button } from '@workspace/ui/components/button';
import { Field, FieldLabel } from '@workspace/ui/components/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@workspace/ui/components/select';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@workspace/ui/components/sheet';
import { ShellButton } from '@workspace/ui/components/shell-button';
import { SlidersHorizontal, X } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { effortLabels } from './model-menu.js';

export function MobileComposerSettings({
  preview,
  mode,
  onModeChange,
  accessMode,
  model,
  models,
  selectedModel,
  effort,
  disabled,
  onRunSettings,
}: {
  preview: boolean;
  mode: string;
  onModeChange: (mode: string) => void;
  accessMode: ReactNode;
  model?: ModelOption;
  models?: readonly ModelOption[];
  selectedModel?: ModelOption;
  effort: RunSettings['effort'];
  disabled?: boolean;
  onRunSettings: (settings: RunSettings) => Promise<void>;
}) {
  return (
    <Sheet>
      <SheetTrigger
        render={
          <Button variant="ghost" className="touch-target" aria-label="Conversation settings" />
        }
      >
        <SlidersHorizontal /> Settings
      </SheetTrigger>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        aria-describedby={undefined}
        className="max-h-dvh overflow-y-auto pb-[env(safe-area-inset-bottom)]"
      >
        <SheetHeader className="flex-row items-center justify-between gap-2">
          <SheetTitle>Conversation settings</SheetTitle>
          <SheetClose render={<ShellButton label="Close settings" size="icon" />}>
            <X />
          </SheetClose>
        </SheetHeader>
        <div className="flex flex-col gap-4 px-4 pb-4">
          {preview && (
            <MobileSelect
              label="Agent mode"
              value={mode}
              options={['Standard mode', 'Plan mode']}
              onChange={onModeChange}
            />
          )}
          {accessMode}
          {model && models && (
            <>
              <MobileSelect
                label="Model"
                value={selectedModel?.id ?? ''}
                options={models.map(({ id }) => id)}
                getLabel={(id) => {
                  const option = models.find((item) => item.id === id);
                  return option ? `${option.name} · ${option.providerName}` : 'Choose model';
                }}
                disabled={disabled}
                onChange={(id) =>
                  void onRunSettings({
                    model: id,
                    effort: 'default',
                  })
                }
              />
              {selectedModel && model.efforts.length > 0 && (
                <MobileSelect
                  label="Effort"
                  value={effort}
                  options={['default', ...model.efforts]}
                  getLabel={(value) => effortLabels[value]}
                  disabled={disabled}
                  onChange={(value) =>
                    void onRunSettings({
                      model: model.id,
                      effort: value,
                    })
                  }
                />
              )}
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function MobileSelect<Value extends string>({
  label,
  value,
  options,
  getLabel = (value) => value,
  disabled,
  onChange,
}: {
  label: string;
  value: Value;
  options: readonly Value[];
  getLabel?(this: void, value: Value): string;
  disabled?: boolean;
  onChange(this: void, value: Value): void;
}) {
  const id = useId();
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next !== null) {
            onChange(next);
          }
        }}
      >
        <SelectTrigger id={id} aria-label={label} className="touch-target w-full">
          <SelectValue>{getLabel(value)}</SelectValue>
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false}>
          <SelectGroup>
            {options.map((option) => (
              <SelectItem key={option} value={option} className="touch-target">
                {getLabel(option)}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </Field>
  );
}
