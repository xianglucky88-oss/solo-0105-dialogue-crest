import {bounded} from './numbers.js';
export function parameters(form) {return {floor:bounded(form.elements.floor,-90,-10),target:bounded(form.elements.target,-54,-3),ceiling:bounded(form.elements.ceiling,-24,-0.1)};}
