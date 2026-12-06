// Sample Google Form response sheet used by the tests (fictional family).
export const HEADERS = [
  'Timestamp', 'Email Address',
  'Parent/Guardian 1 First Name', 'Parent/Guardian 1 Last Name', 'Parent/Guardian 1 Phone',
  'Parent/Guardian 2 First Name', 'Parent/Guardian 2 Last Name', 'Parent/Guardian 2 Phone',
  'Child 1 First Name', 'Child 1 Last Name', 'Child 1 Birthdate', 'Child 1 Allergies',
  'Child 2 First Name', 'Child 2 Last Name', 'Child 2 Birthdate', 'Child 2 Allergies',
  'Child 3 First Name', 'Child 3 Last Name', 'Child 3 Birthdate', 'Child 3 Allergies',
];

export const RIVERA = [
  '11/29/2026 10:14:03', 'maria.rivera@example.com',
  'Maria', 'Rivera', '512-555-0142',
  'Daniel', 'Rivera', '(512) 555-0199',
  'Sofia', 'Rivera', '3/14/2019', 'Peanuts and tree nuts',
  'Mateo', '', '8/2/2022', 'None',
  '', '', '', '',
];

// The same family submits the form again with a new phone number and an allergy update.
export const RIVERA_UPDATE = [
  '12/3/2026 19:40:51', 'maria.rivera@example.com',
  'Maria', 'Rivera', '512-555-0177',
  '', '', '',
  'Sofia', 'Rivera', '3/14/2019', 'Peanuts and tree nuts',
  'Mateo', 'Rivera', '8/2/2022', 'Dairy',
  'Lucia', 'Rivera', '1/5/2026', '',
];
