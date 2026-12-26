'use client';

import { useState, type FormEvent } from 'react';
import { Banner, Button, TextField } from '@/design-system';
import { PageHead } from '@/layouts/Screen';
import { useNavigate } from '@/lib/router';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Student records (screen plan RGY-10). No list or search route exists yet, so the page opens one
 * record by its student ID (the record page reads the real routes of task 67) and says plainly
 * that search comes later. It never lists students it cannot read.
 */
export function FindStudentPage() {
  const navigate = useNavigate();
  const [id, setId] = useState('');
  const [error, setError] = useState('');
  const open = (e: FormEvent) => {
    e.preventDefault();
    const value = id.trim();
    if (!UUID.test(value)) {
      setError('Enter a student ID in the form 00000000-0000-0000-0000-000000000000.');
      return;
    }
    navigate(`/staff/records/${value.toLowerCase()}`);
  };
  return (
    <>
      <PageHead
        title="Student records"
        meta="Grade changes and awards need the registrar and a second person."
      />
      <Banner tone="info" title="Search by name or number is coming.">
        For now, open a record by its student ID.
      </Banner>
      <form className="app-group" onSubmit={open} noValidate style={{ maxWidth: '32rem' }}>
        <TextField
          label="Student ID"
          value={id}
          error={error || undefined}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setId(e.target.value);
            setError('');
          }}
        />
        <div>
          <Button type="submit" variant="primary">
            Open the record
          </Button>
        </div>
      </form>
    </>
  );
}
