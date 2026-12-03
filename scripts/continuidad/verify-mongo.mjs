import { createHash } from 'node:crypto';
import { BSON, MongoClient } from 'mongodb';

const hash = value => createHash('sha256').update(value).digest('hex');
const stable = value => BSON.EJSON.stringify(value, { relaxed: false });
const byName = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

export async function fingerprint(database, collections) {
  if (collections.length === 0) throw new Error('Empty database');
  const result = [];
  for (const info of collections.sort(byName)) {
    if (info.type !== 'collection') throw new Error('Unsupported collection type');
    const collection = database.collection(info.name);
    const digest = createHash('sha256');
    let count = 0;
    for await (const document of collection.find({}, {
      raw: true,
      sort: { _id: 1 },
      collation: { locale: 'simple' }
    })) {
      digest.update(document);
      count++;
    }
    const indexes = (await collection.listIndexes({ promoteValues: false }).toArray()).sort(byName);
    result.push({
      name: info.name,
      count,
      bsonSha256: digest.digest('hex'),
      optionsSha256: hash(stable(info.options)),
      indexes: indexes.map(index => ({
        name: index.name,
        definitionSha256: hash(stable(Object.fromEntries(Object.entries(index).sort(([a], [b]) => a.localeCompare(b)))))
      }))
    });
  }
  return result;
}

async function run() {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { action, database, uri } = JSON.parse(input);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000, readPreference: 'primary' });
  try {
    const db = client.db(database);
    const collections = await db.listCollections({}, { promoteValues: false }).toArray();
    if (action === 'empty') {
      if (collections.length > 0) process.exitCode = 3;
      else console.log('true');
    } else if (action === 'fingerprint') {
      console.log(JSON.stringify(await fingerprint(db, collections)));
    } else {
      throw new Error('Unknown action');
    }
  } finally {
    await client.close();
  }
}

run().catch(() => { process.exitCode = 1; });
