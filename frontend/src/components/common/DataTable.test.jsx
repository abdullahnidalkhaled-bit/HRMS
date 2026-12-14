import { render, screen, within } from '@testing-library/react'
import { describe, expect, test } from 'vitest'
import { DataTable } from '@/components/common/DataTable'

const rows = [{ id: 'r1', name: 'Alpha' }]
const columns = (withActions) => [
  { id: 'name', header: 'Name', mobile: 'title', cell: (row) => row.name },
  { id: 'status', header: 'Status', cell: () => 'Active' },
  ...(withActions ? [{ id: 'actions', header: 'Actions', mobile: 'actions', cell: () => <button type="button">Row menu</button> }] : []),
]

// Layout is checked in a real browser (a tablet's card is narrower than a wide table, and the row menu used to be scrolled out of sight); this only guards WHICH column is pinned.
describe('the actions column of a table stays at the end of the row while the table scrolls sideways', () => {
  test('only the actions column (its header and its cells) is pinned; the data columns scroll', () => {
    render(<DataTable columns={columns(true)} rows={rows} getRowKey={(row) => row.id} caption="People" />)
    const table = screen.getByRole('table', { name: 'People' })

    const headers = within(table).getAllByRole('columnheader')
    expect(headers.map((header) => header.textContent)).toEqual(['Name', 'Status', 'Actions'])
    expect(headers.map((header) => header.className.includes('sticky'))).toEqual([false, false, true])

    const cells = within(within(table).getAllByRole('row')[1]).getAllByRole('cell')
    expect(cells.map((cell) => cell.className.includes('sticky'))).toEqual([false, false, true])
    expect(within(cells[2]).getByRole('button', { name: 'Row menu' })).toBeInTheDocument()
  })

  test('a table without an actions column pins nothing', () => {
    render(<DataTable columns={columns(false)} rows={rows} getRowKey={(row) => row.id} caption="People" />)
    const table = screen.getByRole('table', { name: 'People' })
    for (const cell of [...within(table).getAllByRole('columnheader'), ...within(table).getAllByRole('cell')]) expect(cell.className).not.toContain('sticky')
  })
})
