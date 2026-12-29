"use client";

import {
  MILESTONE_STATUS_LABELS,
  PRIORITY_LABELS,
  TASK_STATUS_LABELS,
  taskOrder,
  type Milestone,
  type Task,
  type VentureDetail,
} from "../../src/ventures/client";
import { Refused, text, useAddForm } from "../opportunities/add-form";
import type { Act } from "../opportunities/opportunity-detail";
import { EditItem } from "./edit-item";

function options(labels: Record<string, string>) {
  return Object.entries(labels).map(([key, label]) => (
    <option key={key} value={key}>
      {label}
    </option>
  ));
}

const taskFields = (data: FormData, status: string) => ({
  title: text(data, "title"),
  notes: text(data, "notes"),
  priority: text(data, "priority"),
  dueOn: text(data, "dueOn") || null,
  status,
});

function TaskInputs({ value }: { value?: Task }) {
  return (
    <>
      <label>
        Task title
        <input
          name="title"
          defaultValue={value?.title}
          required
          maxLength={200}
        />
      </label>
      <label>
        Notes
        <textarea
          name="notes"
          defaultValue={value?.notes}
          rows={2}
          maxLength={5000}
        />
      </label>
      <label>
        Priority
        <select name="priority" defaultValue={value?.priority ?? "normal"}>
          {options(PRIORITY_LABELS)}
        </select>
      </label>
      <label>
        Due date (optional)
        <input type="date" name="dueOn" defaultValue={value?.dueOn ?? ""} />
      </label>
    </>
  );
}

const milestoneFields = (data: FormData, status: string) => ({
  title: text(data, "title"),
  targetOn: text(data, "targetOn") || null,
  status,
});

function MilestoneInputs({ value }: { value?: Milestone }) {
  return (
    <>
      <label>
        Milestone title
        <input
          name="title"
          defaultValue={value?.title}
          required
          maxLength={200}
        />
      </label>
      <label>
        Target date (optional)
        <input
          type="date"
          name="targetOn"
          defaultValue={value?.targetOn ?? ""}
        />
      </label>
    </>
  );
}

/** Tasks and milestones. A status is set in the list, the rest in a form. */
export function PlanPanel({ found, act }: { found: VentureDetail; act: Act }) {
  const task = useAddForm(act, (data, id) => ({
    action: "add_task",
    id,
    fields: taskFields(data, "open"),
  }));
  const milestone = useAddForm(act, (data, id) => ({
    action: "add_milestone",
    id,
    fields: milestoneFields(data, "planned"),
  }));

  return (
    <section className="panel detail-panel" aria-label="Tasks and milestones">
      <h2>Tasks</h2>
      {found.tasks.length === 0 && <p>No tasks yet.</p>}
      {[...found.tasks].sort(taskOrder).map((item) => {
        const { id, revision, ...fields } = item;
        return (
          <article key={id} className="experiment" aria-label={item.title}>
            <h3>{item.title}</h3>
            <p>
              Priority: {PRIORITY_LABELS[item.priority]}. Due:{" "}
              {item.dueOn ?? "no date"}.
            </p>
            {item.notes && <p className="signal-text">{item.notes}</p>}
            <label>
              Status{" "}
              <select
                aria-label={`Status of ${item.title}`}
                value={item.status}
                onChange={(event) =>
                  void act({
                    action: "edit_task",
                    id,
                    expectedRevision: revision,
                    fields: { ...fields, status: event.target.value },
                  })
                }
              >
                {options(TASK_STATUS_LABELS)}
              </select>
            </label>
            <EditItem
              item={item}
              label={item.title}
              request={(data, saved) => ({
                action: "edit_task",
                id: saved.id,
                expectedRevision: saved.revision,
                fields: taskFields(data, saved.status),
              })}
              inputs={(shown) => <TaskInputs value={shown} />}
              act={act}
            />
          </article>
        );
      })}
      <details>
        <summary>New task</summary>
        <form
          className="opportunity-form"
          onChange={task.onChange}
          onSubmit={task.onSubmit}
        >
          <TaskInputs />
          <button
            type="submit"
            className="secondary-button"
            disabled={task.busy}
          >
            Add task
          </button>
          <Refused form={task} />
        </form>
      </details>

      <h2>Milestones</h2>
      {found.milestones.length === 0 && <p>No milestones yet.</p>}
      {found.milestones.map((item) => {
        const { id, revision, ...fields } = item;
        return (
          <article key={id} className="experiment" aria-label={item.title}>
            <h3>{item.title}</h3>
            <p>Target: {item.targetOn ?? "no date"}.</p>
            <label>
              Status{" "}
              <select
                aria-label={`Status of ${item.title}`}
                value={item.status}
                onChange={(event) =>
                  void act({
                    action: "edit_milestone",
                    id,
                    expectedRevision: revision,
                    fields: { ...fields, status: event.target.value },
                  })
                }
              >
                {options(MILESTONE_STATUS_LABELS)}
              </select>
            </label>
            <EditItem
              item={item}
              label={item.title}
              request={(data, saved) => ({
                action: "edit_milestone",
                id: saved.id,
                expectedRevision: saved.revision,
                fields: milestoneFields(data, saved.status),
              })}
              inputs={(shown) => <MilestoneInputs value={shown} />}
              act={act}
            />
          </article>
        );
      })}
      <details>
        <summary>New milestone</summary>
        <form
          className="opportunity-form"
          onChange={milestone.onChange}
          onSubmit={milestone.onSubmit}
        >
          <MilestoneInputs />
          <button
            type="submit"
            className="secondary-button"
            disabled={milestone.busy}
          >
            Add milestone
          </button>
          <Refused form={milestone} />
        </form>
      </details>
    </section>
  );
}
