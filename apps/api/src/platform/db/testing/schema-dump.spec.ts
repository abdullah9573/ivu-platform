import { normalizeSchemaDump } from './global-setup.js';

describe('normalizeSchemaDump', () => {
  it('drops pg_partman child partitions, whose months depend on the day of the run', () => {
    const dump = [
      '--\n-- Name: events; Type: TABLE; Schema: audit; Owner: app_migrator\n--\n\nCREATE TABLE audit.events ();\n',
      '--\n-- Name: events_p20261201; Type: TABLE; Schema: audit; Owner: app_migrator\n--\n\nCREATE TABLE audit.events_p20261201 ();\n',
      '--\n-- Name: events_p20261201 events_p20261201_pkey; Type: CONSTRAINT; Schema: audit; Owner: app_migrator\n--\n\nALTER TABLE x;\n',
      '--\n-- Name: events_p20261201 append_only_truncate; Type: TRIGGER; Schema: audit; Owner: app_migrator\n--\n\nCREATE TRIGGER y;\n',
    ].join('\n');

    const normalized = normalizeSchemaDump(dump);

    expect(normalized).toContain('CREATE TABLE audit.events ();');
    expect(normalized).not.toContain('p20261201');
  });
});
