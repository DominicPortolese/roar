const credits = {
  cat: 'Antonella Quispe Tumay',
  cow: 'Jan Huber',
  dog: 'Oscar Aragon',
  duck: 'Rolf Schmidbauer',
  horse: 'Sarah Olive',
  pig: 'Calum Hill',
  rooster: 'Steven Van Elk',
  sheep: 'Martin Schmidli',
}

export function animalPicture(animal?: string) {
  if (!animal || !Object.hasOwn(credits, animal)) return undefined
  return { src: `/animals/${animal}.webp`, alt: animal, credit: credits[animal as keyof typeof credits], focusY: animal === 'sheep' ? 0.78 : 0.5 }
}