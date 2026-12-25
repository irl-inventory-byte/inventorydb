// Run with node --import tsx scripts/test-ifo-provision.cjs. All writes stay in memory.
const assert = require('node:assert/strict');
const stub = (path, exports) => { require.cache[require.resolve(path)] = { exports }; };
const rows = { users: [], people: [], hubs: [{hub_id:'test',active:'true'}] };
const store = {
  list: async tab => rows[tab],
  init: async () => {},
  upsert: async (tab, [value]) => {
    const key = tab === 'users' ? 'email' : 'person_id';
    rows[tab] = [...rows[tab].filter(row => row[key] !== value[key]), value];
  },
};
let viewer = false;
stub('../src/lib/authz', {requireRole: async role => {assert.equal(role,'admin'); return {email:'admin@example.org'};}});
stub('../src/lib/store/view-only', {refuseIfViewOnly: async () => { if(viewer) throw Error('read-only'); }});
stub('../src/lib/store', {getStore: () => store});
stub('next/cache', {revalidatePath: () => {}});
stub('next/navigation', {redirect: path => {throw Error(path);}});
const {addUser, createIfoForUser, saveUser} = require('../src/app/admin/users/actions');
const form = overrides => {
  const data = new FormData();
  for (const [key,value] of Object.entries({email:'test@example.org', role:'ifo', ifoName:'Test Person', ifoMobile:'+91 98765 43210', ifoHub:'test', ...overrides})) data.set(key,value);
  return data;
};
(async () => {
  await assert.rejects(addUser(form({ifoHub:'unknown'})),/ifoInput/);
  await assert.rejects(addUser(form({ifoMobile:'123'})),/ifoInput/);
  viewer = true;
  await assert.rejects(addUser(form()),/read-only/);
  viewer = false;
  assert.equal(rows.people.length,0);
  await Promise.all([assert.rejects(addUser(form()),/saved=/),assert.rejects(addUser(form()),/error=exists/)]);
  assert.equal(rows.people.length,1);
  assert.equal(rows.users[0].person_id,rows.people[0].person_id);
  assert.equal(rows.people[0].role,'ifo');
  assert.equal(rows.people[0].mobile,'9876543210');
  assert.equal(rows.people[0].linked_user,rows.users[0].email);
  const email = 'unlinked@example.org';
  rows.users.push({email,role:'ifo',active:'true',secondary_role:'qc',person_id:''});
  await assert.rejects(createIfoForUser(form({email})),/ifoConflict/);
  await assert.rejects(saveUser(form({email,person:rows.people[0].person_id})),/ifoTaken/);
  const details = {email,ifoName:'Second Person',ifoMobile:'9123456789'};
  await assert.rejects(createIfoForUser(form(details)),/saved=/);
  await assert.rejects(createIfoForUser(form(details)),/ifoChanged/);
  assert.equal(rows.people.length,2);
  assert.equal(rows.users[1].secondary_role,'qc');
  assert.equal(rows.users[1].person_id,rows.people[1].person_id);
  rows.people.push({...rows.people[0],linked_user:'',person_id:'existing'});
  await assert.rejects(addUser(form({email:'other@example.org',person:'existing'})),/saved=/);
  assert.equal(rows.users[2].person_id,'existing');
  assert.equal(rows.people.length,3);
  console.log('IFO creation, linking, duplicate and conflict checks passed');
})();
