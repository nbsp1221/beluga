import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldSeparator,
} from '@workspace/ui/components/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@workspace/ui/components/select';
import { useId } from 'react';
import {
  type ChatFontSize,
  type WorkCollapseMode,
  type WorkDetailsMode,
  chatFontSizeLabels,
  setChatFontSize,
  setWorkCollapse,
  setWorkDetails,
  useChatFontSize,
  useWorkCollapse,
  useWorkDetails,
  workCollapseLabels,
  workDetailsLabels,
} from './chat-preferences.js';

const chatFontSizeOptions: readonly { value: ChatFontSize; label: string }[] = [
  { value: 'small', label: chatFontSizeLabels.small },
  { value: 'default', label: chatFontSizeLabels.default },
  { value: 'large', label: chatFontSizeLabels.large },
];

const workDetailsOptions: readonly { value: WorkDetailsMode; label: string }[] = [
  { value: 'compact', label: workDetailsLabels.compact },
  { value: 'standard', label: workDetailsLabels.standard },
  { value: 'detailed', label: workDetailsLabels.detailed },
];

const workCollapseOptions: readonly { value: WorkCollapseMode; label: string }[] = [
  { value: 'after-turn', label: workCollapseLabels['after-turn'] },
  { value: 'never', label: workCollapseLabels.never },
  { value: 'always', label: workCollapseLabels.always },
];

function PreferenceSelectField<T extends string>({
  label,
  description,
  value,
  items,
  options,
  onChange,
}: {
  label: string;
  description: string;
  value: T;
  items: Record<T, string>;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  const id = useId();

  return (
    <Field orientation="responsive">
      <FieldContent>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <FieldDescription>{description}</FieldDescription>
      </FieldContent>
      <Select
        value={value}
        items={items}
        onValueChange={(next) => {
          const match = options.find((option) => option.value === next);
          if (match) {
            onChange(match.value);
          }
        }}
      >
        <SelectTrigger id={id} className="touch-target">
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end" alignItemWithTrigger={false}>
          <SelectGroup>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value} className="touch-target">
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </Field>
  );
}

export function ChatDisplaySettingsFields() {
  const fontSize = useChatFontSize();
  const workDetails = useWorkDetails();
  const workCollapse = useWorkCollapse();

  return (
    <>
      <PreferenceSelectField
        label="Conversation font size"
        description="Adjust the text size of messages and work details."
        value={fontSize}
        items={chatFontSizeLabels}
        options={chatFontSizeOptions}
        onChange={setChatFontSize}
      />
      <FieldSeparator />
      <PreferenceSelectField
        label="Work details"
        description="Choose how much reasoning and tool activity appears in Chat."
        value={workDetails}
        items={workDetailsLabels}
        options={workDetailsOptions}
        onChange={setWorkDetails}
      />
      <FieldSeparator />
      <PreferenceSelectField
        label="Collapse work details"
        description="Choose when the work summary collapses automatically."
        value={workCollapse}
        items={workCollapseLabels}
        options={workCollapseOptions}
        onChange={setWorkCollapse}
      />
    </>
  );
}
