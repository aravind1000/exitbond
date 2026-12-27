'use client';
import { useId, useState } from 'react';
export function ContactForm() {
  const safetyNoteId = useId();
  const [state, setState] = useState<{ busy: boolean; message: string; error: boolean }>({
    busy: false,
    message: '',
    error: false,
  });
  async function submit(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setState({ busy: true, message: '', error: false });
    try {
      const response = await fetch('/api/v1/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          email: data.get('email'),
          subject: data.get('subject'),
          message: data.get('message'),
        }),
      });
      const result = await response.json();
      if (!response.ok)
        throw new Error(result.error?.message || 'Your request could not be saved. Please retry.');
      setState({
        busy: false,
        message:
          'Your request was saved. Reference: ' +
          result.id +
          '. Delivery to an operator is not confirmed until notification routing is configured.',
        error: false,
      });
      form.reset();
    } catch (error) {
      setState({
        busy: false,
        message: error instanceof Error ? error.message : 'The service is unavailable. Please retry.',
        error: true,
      });
    }
  }
  return (
    <form className="fields contact-form" onSubmit={submit} aria-busy={state.busy}>
      <label>
        Work email
        <input
          name="email"
          type="email"
          required
          autoComplete="email"
          maxLength={250}
          placeholder="you@company.com"
        />
      </label>
      <label>
        Subject
        <input
          name="subject"
          required
          minLength={3}
          maxLength={160}
          placeholder="A brief summary or existing case reference"
        />
      </label>
      <label>
        How can we help?
        <textarea
          name="message"
          required
          minLength={20}
          maxLength={5000}
          aria-describedby={safetyNoteId}
          placeholder="Tell us what you’re trying to do and where you need help."
        />
      </label>
      <p className="contact-safety-note" id={safetyNoteId}>
        Do not include passwords, private keys, recovery credentials, or document contents.
      </p>
      <button className="button" disabled={state.busy} type="submit">
        {state.busy ? 'Saving your request…' : 'Send request'}
        <span aria-hidden="true">↗</span>
      </button>
      {state.message && (
        <p
          role={state.error ? 'alert' : 'status'}
          className={'notice ' + (state.error ? 'error' : 'success')}
        >
          {state.message}
        </p>
      )}
    </form>
  );
}
