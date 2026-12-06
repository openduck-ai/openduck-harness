import { useTranslation } from 'react-i18next'
import {
  parseTimeInput,
  scheduleToCron,
  timeInputValue,
  WEEKDAYS,
  type FriendlySchedule,
  type ScheduleKind,
} from '@aaif/goose-hub-core'

interface TaskScheduleFieldsProps {
  schedule: FriendlySchedule
  schedulePaused: boolean
  onScheduleChange: (schedule: FriendlySchedule) => void
  onSchedulePausedChange: (paused: boolean) => void
}

export function TaskScheduleFields({
  schedule,
  schedulePaused,
  onScheduleChange,
  onSchedulePausedChange,
}: TaskScheduleFieldsProps) {
  const { t } = useTranslation()
  const weekdays = [
    t('harness.page.schedule.days.sunday'),
    t('harness.page.schedule.days.monday'),
    t('harness.page.schedule.days.tuesday'),
    t('harness.page.schedule.days.wednesday'),
    t('harness.page.schedule.days.thursday'),
    t('harness.page.schedule.days.friday'),
    t('harness.page.schedule.days.saturday'),
  ]

  const handleKindChange = (nextKind: ScheduleKind) => {
    if (nextKind === 'custom') {
      const existingCron = schedule.customCron?.trim() || scheduleToCron(schedule) || ''
      onScheduleChange({
        ...schedule,
        kind: 'custom',
        customCron: existingCron,
      })
      return
    }
    onScheduleChange({
      ...schedule,
      kind: nextKind,
    })
  }

  return (
    <div className="form-group">
      <label className="form-label">{t('harness.page.schedule.automatic')}</label>
      <select
        className="form-input"
        value={schedule.kind}
        onChange={e => handleKindChange(e.target.value as ScheduleKind)}
      >
        <option value="none">{t('harness.page.schedule.manualOption')}</option>
        <option value="hourly">{t('harness.page.schedule.hourly')}</option>
        <option value="daily">{t('harness.page.schedule.dailyOption')}</option>
        <option value="weekdays">{t('harness.page.schedule.weekdaysOption')}</option>
        <option value="weekly">{t('harness.page.schedule.weeklyOption')}</option>
        <option value="custom">{t('harness.page.schedule.customOption')}</option>
      </select>

      {(schedule.kind === 'daily' || schedule.kind === 'weekdays' || schedule.kind === 'weekly') && (
        <div className="schedule-fields">
          {schedule.kind === 'weekly' && (
            <label className="form-group">
              <span className="form-label">{t('harness.page.schedule.dayLabel')}</span>
              <select
                className="form-input"
                value={schedule.weekday}
                onChange={e =>
                  onScheduleChange({
                    ...schedule,
                    weekday: Number(e.target.value),
                  })
                }
              >
                {WEEKDAYS.map((day, index) => (
                  <option key={day} value={index}>
                    {weekdays[index]}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="form-group">
            <span className="form-label">{t('harness.page.schedule.timeLabel')}</span>
            <input
              type="time"
              className="form-input"
              value={timeInputValue(schedule.hour, schedule.minute)}
              onChange={e =>
                onScheduleChange({
                  ...schedule,
                  ...parseTimeInput(e.target.value),
                })
              }
            />
          </label>
        </div>
      )}

      {schedule.kind === 'custom' && (
        <div className="schedule-fields">
          <label className="form-group">
            <span className="form-label">{t('harness.page.schedule.cronLabel')}</span>
            <input
              type="text"
              className="form-input"
              value={schedule.customCron ?? ''}
              onChange={e =>
                onScheduleChange({
                  ...schedule,
                  customCron: e.target.value,
                })
              }
              placeholder={t('chat.tasks.cronPlaceholder')}
            />
            <span className="form-hint">{t('harness.page.schedule.cronHint')}</span>
          </label>
        </div>
      )}

      {schedule.kind !== 'none' && (
        <label className="form-checkbox-label mt-2">
          <input
            type="checkbox"
            checked={schedulePaused}
            onChange={e => onSchedulePausedChange(e.target.checked)}
          />
          <span>{t('harness.page.schedule.pause')}</span>
        </label>
      )}
    </div>
  )
}
